// A Mailpit instance as a source: its mail is copied in through Mailpit's HTTP API.
//
// New mail comes from Mailpit's event stream (the websocket the Mailpit UI uses, /api/events),
// and a reconcile against GET /api/v1/messages runs whenever the stream (re)connects and on a timer,
// so nothing is lost while the stream or Mailpit is down. When events are off or the stream can't
// connect, the timer is the only way in (every pollSeconds). Each message is fetched as its raw
// source and parsed like SMTP mail, so bodies, attachments and headers arrive as Mailpit got them.
//
// Each Mailpit message id is recorded with the message, in the same transaction, so a message
// never comes in twice: not from a repeated event, an event racing a reconcile, or a restart of
// either side. The record outlives the message here, so mail deleted in devmailbox (or by
// retention) stays deleted. Mail deleted in Mailpit stays in devmailbox; its record is dropped once
// a full listing no longer shows it. A Mailpit restart is a reconnect: with a fresh database its
// ids are new, so its new mail comes in and nothing is repeated.

import type { Mail } from "../mail.ts";
import type { NewMessage } from "../message.ts";
import { parseMime } from "../mime.ts";
import { compileRoutes, route, type CompiledRoutes, type MailpitSettings } from "./settings.ts";

export type SourceState = "starting" | "live" | "polling" | "error" | "stopped";

export interface SourceStatus {
  /**
   * live: following Mailpit's event stream. polling: reachable, checked every pollSeconds (events
   * off, or the stream is down). error: the last request failed (see `error`); retrying.
   */
  state: SourceState;
  error: string | null;
  /** When the last reconcile finished. */
  lastSyncAt: string | null;
  /** Mailpit's version, from its event stream. */
  version: string | null;
}

interface Address {
  Name?: string;
  Address?: string;
}

/** Mailpit's MessageSummary, as GET /api/v1/messages and "new" events carry it. */
export interface MailpitSummary {
  ID: string;
  MessageID?: string;
  From?: Address | null;
  To?: Address[] | null;
  Created?: string;
  Tags?: string[] | null;
  Username?: string;
  Size?: number;
}

const PAGE = 200;
/** While the event stream is live, reconcile this often anyway. */
const LIVE_RECONCILE_MS = 60_000;
/** A full listing (which also forgets deleted items) at least this often. */
const FULL_RECONCILE_MS = 5 * 60_000;
/** Mail Mailpit received longer ago than this keeps Mailpit's time; newer mail gets ours. */
const KEEP_TIME_AFTER_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

class Gone extends Error {}

export class MailpitSource {
  readonly settings: MailpitSettings;
  status: SourceStatus = { state: "starting", error: null, lastSyncAt: null, version: null };
  /** The URL without credentials, for display and links. */
  readonly url: string;
  private readonly auth: string | null;
  private readonly routes: CompiledRoutes;
  private ws: WebSocket | null = null;
  private wsLive = false;
  private backoff = 1000;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private wsTimer: ReturnType<typeof setTimeout> | null = null;
  private fullTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFull = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    settings: MailpitSettings,
    private mail: Mail,
    private onChange: () => void = () => {},
  ) {
    this.settings = settings;
    const u = new URL(settings.url);
    this.auth =
      u.username || u.password
        ? `Basic ${btoa(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`)}`
        : null;
    u.username = "";
    u.password = "";
    this.url = u.toString().replace(/\/+$/, "");
    this.routes = compileRoutes(settings.routes);
  }

  get name() {
    return this.settings.name;
  }

  start() {
    this.stopped = false;
    void this.sync(true);
    if (this.settings.events) this.connect();
  }

  async stop() {
    this.stopped = true;
    for (const t of [this.tickTimer, this.wsTimer, this.fullTimer]) if (t) clearTimeout(t);
    this.ws?.close();
    this.ws = null;
    this.wsLive = false;
    await this.chain.catch(() => {});
    this.setStatus({ state: "stopped" });
  }

  /**
   * Reconcile with Mailpit now (queued behind anything running), then schedule the next one.
   * `full` lists everything and forgets items Mailpit no longer has.
   */
  sync(full = false): Promise<void> {
    return this.enqueue(async () => {
      if (this.tickTimer) clearTimeout(this.tickTimer);
      try {
        await this.reconcile(full || Date.now() - this.lastFull > FULL_RECONCILE_MS);
        this.setStatus({
          state: this.wsLive ? "live" : "polling",
          error: null,
          lastSyncAt: new Date().toISOString(),
        });
      } catch (e) {
        this.setStatus({ state: "error", error: describe(e) });
      } finally {
        if (!this.stopped)
          this.tickTimer = setTimeout(
            () => void this.sync(),
            this.wsLive ? LIVE_RECONCILE_MS : this.settings.pollSeconds * 1000,
          );
      }
    });
  }

  // ---------- Mailpit's API ----------

  private async get(path: string): Promise<Response> {
    const res = await fetch(`${this.url}${path}`, {
      headers: this.auth ? { authorization: this.auth } : {},
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: "error",
    });
    if (res.status === 404 && path.includes("/message/")) throw new Gone();
    if (!res.ok)
      throw new Error(
        `Mailpit answered ${res.status} to GET ${path}${res.status === 401 ? " (put its credentials in the URL: http://user:pass@host)" : ""}`,
      );
    return res;
  }

  private async reconcile(full: boolean) {
    const name = this.name;
    const { store } = this.mail;
    const known = store.sourceItems(name);
    const listed = new Set<string>();
    const fresh: MailpitSummary[] = [];
    let complete = false;
    // newest first; stop at the first page with nothing new unless listing everything
    for (let start = 0; ; start += PAGE) {
      const page = (await (await this.get(`/api/v1/messages?start=${start}&limit=${PAGE}`)).json()) as {
        messages?: MailpitSummary[] | null;
      };
      const messages = page.messages ?? [];
      let anyNew = false;
      for (const s of messages) {
        if (!s?.ID || listed.has(s.ID)) continue;
        listed.add(s.ID);
        if (!known.has(s.ID)) {
          fresh.push(s);
          anyNew = true;
        }
      }
      if (messages.length < PAGE) {
        complete = true;
        break;
      }
      if (!full && !anyNew) break;
    }
    if (store.sourceSyncedAt(name) === null && !this.settings.backfill)
      store.skipSourceItems(name, fresh.map((s) => s.ID));
    else for (const s of fresh.reverse()) await this.take(s);
    if (complete) {
      store.forgetSourceItems(name, listed);
      this.lastFull = Date.now();
    }
    store.setSourceSynced(name);
  }

  /** Copy one Mailpit message in, unless it came in before. */
  private async take(s: MailpitSummary) {
    const { store } = this.mail;
    if (store.hasSourceItem(this.name, s.ID)) return;
    let raw: Uint8Array;
    try {
      raw = new Uint8Array(await (await this.get(`/api/v1/message/${encodeURIComponent(s.ID)}/raw`)).arrayBuffer());
    } catch (e) {
      if (e instanceof Gone) return; // deleted in Mailpit since it was listed
      throw e;
    }
    const parsed = await parseMime(raw);
    const received = s.Created ? Date.parse(s.Created) : Number.NaN;
    const now = Date.now();
    const m: NewMessage = {
      ...parsed,
      from: parsed.from || (s.From?.Address ?? ""),
      mailbox: this.settings.mailbox,
      provider: "mailpit",
      source: this.name,
      envelope: null,
      providerData: {
        mailpitUrl: this.url,
        mailpitId: s.ID,
        receivedAt: s.Created ?? null,
        tags: s.Tags ?? [],
        username: s.Username || null,
      },
    };
    this.mail.ingestItem(
      { ...m, mailbox: route(this.routes, m) },
      {
        item: { source: this.name, itemId: s.ID },
        // fresh mail is stamped with our clock, so `since` from mark_time works whatever
        // Mailpit's clock says; older mail (a backfill, a catch-up) keeps when Mailpit got it
        createdAt:
          Number.isFinite(received) && received < now - KEEP_TIME_AFTER_MS
            ? new Date(received)
            : new Date(now),
      },
    );
  }

  // ---------- the event stream ----------

  private connect() {
    if (this.stopped) return;
    const ws = new WebSocket(
      `${this.url.replace(/^http/, "ws")}/api/events`,
      // Bun lets a client send headers, for Mailpit's basic auth
      (this.auth ? { headers: { authorization: this.auth } } : undefined) as never,
    );
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.wsLive = true;
      this.backoff = 1000;
      // whatever arrived while the stream was down
      void this.sync(true);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let event: { Type?: string; Data?: unknown };
      try {
        event = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (event.Type === "new" && event.Data && typeof (event.Data as MailpitSummary).ID === "string") {
        const s = event.Data as MailpitSummary;
        void this.enqueue(() =>
          this.take(s).catch((err) => this.setStatus({ state: "error", error: describe(err) })),
        );
      } else if (event.Type === "stats") {
        const v = (event.Data as { Version?: string } | null)?.Version;
        if (v && v !== this.status.version) this.setStatus({ version: v });
      } else if (event.Type === "delete" || event.Type === "truncate" || event.Type === "prune") {
        // forget what's gone, after a burst of deletes settles
        if (this.fullTimer) clearTimeout(this.fullTimer);
        this.fullTimer = setTimeout(() => void this.sync(true), 2000);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      const wasLive = this.wsLive;
      this.wsLive = false;
      if (this.stopped) return;
      if (wasLive && this.status.state === "live") this.setStatus({ state: "polling" });
      // poll while the stream is down
      void this.sync();
      this.wsTimer = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    };
  }

  // ---------- plumbing ----------

  /** One thing at a time per source, so events and reconciles never race. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private setStatus(patch: Partial<SourceStatus>) {
    const next = { ...this.status, ...patch };
    const changed = next.state !== this.status.state || next.error !== this.status.error;
    this.status = next;
    if (changed) this.onChange();
  }
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  if (e.name === "TimeoutError") return "Mailpit didn't answer in time";
  const cause = (e as { cause?: unknown }).cause;
  const message = cause instanceof Error ? `${e.message}: ${cause.message}` : e.message;
  // Bun's fetch errors end with a hint about its own options
  return message.replace(/\s*For more information, pass `verbose: true`.*$/s, "");
}
