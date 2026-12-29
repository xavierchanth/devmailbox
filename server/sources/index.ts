// Every way mail comes in, as one list: the SMTP sink and the provider APIs (built in), and Mailpit
// instances that devmailbox pulls from, defined in the config file or added through /api (those
// are stored, so they survive a restart). Each maps its mail to a mailbox: by credential (SMTP
// username, Resend API key) or a fixed mailbox, with optional routes in front.

import type { Config } from "../config.ts";
import type { Mail } from "../mail.ts";
import { PROVIDERS } from "../providers/index.ts";
import { MailpitSource, type SourceStatus } from "./mailpit.ts";
import { mailpitSettings, SettingsError, type MailpitSettings, type Route } from "./settings.ts";

export interface SourceInfo {
  name: string;
  kind: "smtp" | "mailpit" | string;
  /** builtin: SMTP and the provider APIs. config: the config file or DEVMAILBOX_MAILPIT. api: added through /api. */
  definedIn: "builtin" | "config" | "api";
  /** The mailbox its mail goes to, or null when each message picks one (by credential). */
  mailbox: string | null;
  /** How a message's mailbox is picked, in words. */
  mailboxRule: string;
  routes: Route[];
  /** Mailpit's address, without credentials. */
  url: string | null;
  /** Mailpit settings: backfill, events, pollSeconds. */
  settings: { backfill: boolean; events: boolean; pollSeconds: number } | null;
  status: {
    state: SourceStatus["state"] | "listening" | "off";
    error: string | null;
    lastSyncAt: string | null;
    version: string | null;
  };
  /** Messages from it in devmailbox now. */
  messages: number;
}

export class SourceError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Entry {
  source: MailpitSource;
  definedIn: "config" | "api";
}

export class Sources {
  private mailpit = new Map<string, Entry>();

  constructor(
    private mail: Mail,
    private cfg: Config,
    private smtpPort: () => number | null,
  ) {}

  /** Start the configured sources, then the stored ones (a config source wins a name clash). */
  start() {
    for (const s of this.cfg.sources.mailpit) this.run(s, "config");
    for (const stored of this.mail.store.storedSources()) {
      if (stored.kind !== "mailpit") continue;
      if (this.mailpit.has(stored.name)) {
        console.warn(
          `devmailbox: source "${stored.name}" is in the config file and was also added through /api; using the config file's`,
        );
        continue;
      }
      try {
        this.run(
          mailpitSettings(
            { ...(stored.settings as object), name: stored.name },
            `stored source "${stored.name}"`,
          ),
          "api",
        );
      } catch (e) {
        console.error(`devmailbox: skipping stored source "${stored.name}":`, (e as Error).message);
      }
    }
  }

  async stop() {
    await Promise.all([...this.mailpit.values()].map((e) => e.source.stop()));
    this.mailpit.clear();
  }

  private run(settings: MailpitSettings, definedIn: Entry["definedIn"]) {
    const source = new MailpitSource(settings, this.mail, () =>
      this.mail.notifySource(settings.name),
    );
    this.mailpit.set(settings.name, { source, definedIn });
    source.start();
    return source;
  }

  list(): SourceInfo[] {
    const counts = this.mail.store.sourceCounts();
    const n = (name: string) => counts.get(name) ?? 0;
    const port = this.smtpPort();
    const none = { error: null, lastSyncAt: null, version: null };
    const builtin: SourceInfo[] = [
      {
        name: "smtp",
        kind: "smtp",
        definedIn: "builtin",
        mailbox: null,
        mailboxRule: "the SMTP username, else default",
        routes: this.cfg.sources.smtp.routes,
        url: null,
        settings: null,
        status: { state: port === null ? "off" : "listening", ...none },
        messages: n("smtp"),
      },
      ...Object.keys(PROVIDERS).map(
        (name): SourceInfo => ({
          name,
          kind: name,
          definedIn: "builtin",
          mailbox: null,
          mailboxRule: "the API key (re_slot3 → slot3), else default",
          routes: [],
          url: null,
          settings: null,
          status: { state: "listening", ...none },
          messages: n(name),
        }),
      ),
    ];
    return [...builtin, ...[...this.mailpit.values()].map((e) => this.info(e, n(e.source.name)))];
  }

  get(name: string): SourceInfo | null {
    return this.list().find((s) => s.name === name) ?? null;
  }

  private info({ source, definedIn }: Entry, messages: number): SourceInfo {
    const s = source.settings;
    return {
      name: s.name,
      kind: "mailpit",
      definedIn,
      mailbox: s.mailbox,
      mailboxRule: s.routes.length ? `routes, else ${s.mailbox}` : s.mailbox,
      routes: s.routes,
      url: source.url,
      settings: { backfill: s.backfill, events: s.events, pollSeconds: s.pollSeconds },
      status: { ...source.status },
      messages,
    };
  }

  /** Add or replace a Mailpit source through /api. It's stored and starts at once. */
  async put(name: string, body: Record<string, unknown>): Promise<{ source: SourceInfo; created: boolean }> {
    if (!this.cfg.sources.api)
      throw new SourceError(403, "forbidden", "adding sources through the API is off (sources.api in the config)");
    const kind = body.kind ?? "mailpit";
    if (kind !== "mailpit")
      throw new SourceError(400, "bad_request", `kind: only "mailpit" sources can be added`);
    let settings: MailpitSettings;
    try {
      settings = mailpitSettings({ ...body, kind: undefined, name }, "source");
    } catch (e) {
      if (e instanceof SettingsError) throw new SourceError(400, "bad_request", e.message);
      throw e;
    }
    if (this.isFixed(settings.name))
      throw new SourceError(
        409,
        "conflict",
        `"${settings.name}" is ${this.mailpit.has(settings.name) ? "defined in the config file" : "built in"}; it can't be changed through the API`,
      );
    const prior = this.mailpit.get(settings.name);
    const store = this.mail.store;
    if (prior) {
      await prior.source.stop();
      this.mailpit.delete(settings.name);
      // another Mailpit: its message ids mean nothing here
      if (prior.source.settings.url !== settings.url) store.forgetSource(settings.name);
    }
    store.putStoredSource(settings.name, "mailpit", { ...settings, name: undefined });
    this.run(settings, "api");
    this.mail.notifySource(settings.name);
    return { source: this.get(settings.name)!, created: !prior };
  }

  /** Remove a source added through /api. Its messages stay. */
  async remove(name: string) {
    if (this.isFixed(name))
      throw new SourceError(
        409,
        "conflict",
        `"${name}" is ${this.mailpit.has(name) ? "defined in the config file" : "built in"}; it can't be removed through the API`,
      );
    const entry = this.mailpit.get(name);
    if (!entry) throw new SourceError(404, "not_found", `source not found`);
    await entry.source.stop();
    this.mailpit.delete(name);
    this.mail.store.deleteStoredSource(name);
    this.mail.store.forgetSource(name);
    this.mail.notifySource(name);
  }

  /** Reconcile every Mailpit source now. */
  async syncAll() {
    await Promise.all([...this.mailpit.values()].map((e) => e.source.sync(true)));
  }

  private isFixed(name: string) {
    return (
      name === "smtp" ||
      name in PROVIDERS ||
      this.mailpit.get(name)?.definedIn === "config"
    );
  }
}
