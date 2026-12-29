// What a source is configured with, from the config file, DEVMAILBOX_MAILPIT or /api, checked in
// one place so every way of adding a source accepts and refuses the same things.

import { normalizeMailbox, type NewMessage } from "../message.ts";
import { matches, parseQuery, QueryError, type Query } from "../query.ts";
import { searchable } from "../store.ts";

/** Sends matching mail to another mailbox. `match` is a search query, e.g. "to:@ops.test". */
export interface Route {
  match: string;
  mailbox: string;
}

export interface MailpitSettings {
  /** Names the source: what `source:` searches for and what /api/sources/{name} addresses. */
  name: string;
  /** Mailpit's web address (with its --webroot, if any), e.g. http://devbox:54324. */
  url: string;
  /** Where its mail goes. Default: the source's name. */
  mailbox: string;
  /** Checked in order before `mailbox`; the first match wins. */
  routes: Route[];
  /** Take in the mail Mailpit already holds the first time it's reached. Default true. */
  backfill: boolean;
  /** Follow Mailpit's event stream (websocket) for new mail. Default true. */
  events: boolean;
  /** How often to poll when events are off or the stream is down, in seconds. Default 5. */
  pollSeconds: number;
}

export class SettingsError extends Error {}

/** Names taken by the built-in sources and the paths a source can't be called. */
export const BUILTIN_SOURCES = new Set(["smtp", "resend", "api", "mcp", "mailpit"]);
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function sourceName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!NAME.test(name))
    throw new SettingsError(
      `source name "${String(raw)}": use 1–64 of a-z, 0-9, ".", "_" and "-", starting with a letter or digit`,
    );
  if (BUILTIN_SOURCES.has(name))
    throw new SettingsError(`source name "${name}" is reserved`);
  return name;
}

export function routes(raw: unknown, where: string): Route[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new SettingsError(`${where}.routes: expected a list`);
  return raw.map((r, i) => {
    const at = `${where}.routes[${i}]`;
    if (!r || typeof r !== "object") throw new SettingsError(`${at}: expected { match, mailbox }`);
    const { match, mailbox } = r as Record<string, unknown>;
    if (typeof match !== "string" || !match.trim())
      throw new SettingsError(`${at}.match: expected a search query, e.g. "to:@ops.test"`);
    if (typeof mailbox !== "string" || !mailbox.trim())
      throw new SettingsError(`${at}.mailbox: expected a mailbox name`);
    try {
      parseQuery(match);
    } catch (e) {
      if (e instanceof QueryError) throw new SettingsError(`${at}.match: ${e.message}`);
      throw e;
    }
    return { match: match.trim(), mailbox: normalizeMailbox(mailbox) };
  });
}

/** An http(s) URL, without a trailing slash. Credentials in it are kept (sent as basic auth). */
function mailpitUrl(raw: unknown, where: string): string {
  let url: URL | null = null;
  try {
    url = typeof raw === "string" ? new URL(raw.trim()) : null;
  } catch {}
  if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash)
    throw new SettingsError(`${where}.url: expected Mailpit's http(s) address, e.g. http://localhost:8025`);
  return url.toString().replace(/\/+$/, "");
}

export function mailpitSettings(raw: unknown, where = "mailpit"): MailpitSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new SettingsError(`${where}: expected { name, url, … }`);
  const r = raw as Record<string, unknown>;
  const known = new Set(["name", "url", "mailbox", "routes", "backfill", "events", "pollSeconds", "kind"]);
  const unknown = Object.keys(r).filter((k) => !known.has(k));
  if (unknown.length) throw new SettingsError(`${where}: unknown setting ${unknown.join(", ")}`);
  const name = sourceName(r.name);
  const at = `${where} "${name}"`;
  const bool = (k: string, d: boolean) => {
    if (r[k] === undefined) return d;
    if (typeof r[k] !== "boolean") throw new SettingsError(`${at}.${k}: expected true or false`);
    return r[k] as boolean;
  };
  const poll = r.pollSeconds ?? 5;
  if (typeof poll !== "number" || !(poll >= 1 && poll <= 3600))
    throw new SettingsError(`${at}.pollSeconds: expected 1 to 3600`);
  if (r.mailbox !== undefined && (typeof r.mailbox !== "string" || !r.mailbox.trim()))
    throw new SettingsError(`${at}.mailbox: expected a mailbox name`);
  return {
    name,
    url: mailpitUrl(r.url, at),
    mailbox: normalizeMailbox((r.mailbox as string | undefined) ?? name),
    routes: routes(r.routes, at),
    backfill: bool("backfill", true),
    events: bool("events", true),
    pollSeconds: poll,
  };
}

/**
 * DEVMAILBOX_MAILPIT: a JSON list of sources, or `name=url` pairs separated by commas or spaces
 * (each into the mailbox of the same name).
 */
export function mailpitFromEnv(v: string): MailpitSettings[] {
  const t = v.trim();
  if (!t) return [];
  if (t.startsWith("["))
    try {
      return unique((JSON.parse(t) as unknown[]).map((s, i) => mailpitSettings(s, `DEVMAILBOX_MAILPIT[${i}]`)));
    } catch (e) {
      if (e instanceof SyntaxError) throw new SettingsError(`DEVMAILBOX_MAILPIT: ${e.message}`);
      throw e;
    }
  return unique(
    t.split(/[\s,]+/).filter(Boolean).map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 1) throw new SettingsError(`DEVMAILBOX_MAILPIT: expected name=url, got "${pair}"`);
      return mailpitSettings(
        { name: pair.slice(0, eq), url: pair.slice(eq + 1) },
        "DEVMAILBOX_MAILPIT",
      );
    }),
  );
}

export function unique(list: MailpitSettings[]): MailpitSettings[] {
  const seen = new Set<string>();
  for (const s of list) {
    if (seen.has(s.name)) throw new SettingsError(`two Mailpit sources are named "${s.name}"`);
    seen.add(s.name);
  }
  return list;
}

/** Route compiled once: the parsed query next to the mailbox it picks. */
export type CompiledRoutes = Array<{ query: Query; mailbox: string }>;

export const compileRoutes = (list: Route[]): CompiledRoutes =>
  list.map((r) => ({ query: parseQuery(r.match), mailbox: r.mailbox }));

/**
 * The mailbox for a message: the first route whose query matches it, else the mailbox it already
 * has (the source's own rule: a fixed mailbox, or the SMTP username). `mailbox:` in a route's query
 * tests that one.
 */
export function route(list: CompiledRoutes, m: NewMessage): string {
  if (!list.length) return m.mailbox;
  const s = searchable(m, new Date().toISOString());
  return list.find((r) => matches(r.query, s))?.mailbox ?? m.mailbox;
}
