// A stand-in for Mailpit's HTTP API and event stream, as much as devmailbox uses: GET
// /api/v1/messages, GET /api/v1/message/{id}/raw and the /api/events websocket, with Mailpit's
// shapes (checked against Mailpit 1.34's OpenAPI document and its live events). Tests can restart
// it, wipe it, delete from it and require basic auth.

import type { Server, ServerWebSocket } from "bun";
import type Mail from "nodemailer/lib/mailer";
import MailComposer from "nodemailer/lib/mail-composer";

interface Address {
  Name: string;
  Address: string;
}

export interface Summary {
  ID: string;
  MessageID: string;
  Read: boolean;
  From: Address;
  To: Address[];
  Cc: Address[] | null;
  Bcc: Address[];
  ReplyTo: Address[];
  Subject: string;
  Created: string;
  Username: string;
  Tags: string[];
  Size: number;
  Attachments: number;
  Snippet: string;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const mailpitId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(22)), (b) => ALPHABET[b % ALPHABET.length]).join("");

function addresses(v: Mail.Options["to"]): Address[] {
  const list = v === undefined ? [] : Array.isArray(v) ? v : [v];
  return list.flatMap((a) =>
    typeof a === "string"
      ? a.split(",").map((s) => {
          const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(s);
          return m ? { Name: m[1]!.replace(/^"|"$/g, ""), Address: m[2]! } : { Name: "", Address: s.trim() };
        })
      : "address" in a
        ? [{ Name: a.name ?? "", Address: a.address ?? "" }]
        : [],
  );
}

export class FakeMailpit {
  /** Newest first, like Mailpit lists them. */
  messages: Array<{ summary: Summary; raw: Uint8Array }> = [];
  requests: string[] = [];
  private server: Server<undefined> | null = null;
  private sockets = new Set<ServerWebSocket<undefined>>();
  private port = 0;

  constructor(private opts: { webroot?: string; auth?: { user: string; pass: string } } = {}) {}

  get url() {
    return `http://127.0.0.1:${this.port}${this.opts.webroot ?? ""}`;
  }

  get connections() {
    return this.sockets.size;
  }

  start() {
    const root = this.opts.webroot ?? "";
    const expected = this.opts.auth
      ? `Basic ${btoa(`${this.opts.auth.user}:${this.opts.auth.pass}`)}`
      : null;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: this.port,
      fetch: (req, server) => {
        const url = new URL(req.url);
        this.requests.push(`${req.method} ${url.pathname}${url.search}`);
        if (expected && req.headers.get("authorization") !== expected)
          return new Response("Unauthorised.\n", { status: 401 });
        if (!url.pathname.startsWith(root)) return new Response("404 page not found\n", { status: 404 });
        const path = url.pathname.slice(root.length);
        if (path === "/api/events")
          return server.upgrade(req) ? undefined : new Response("expected a websocket", { status: 400 });
        if (path === "/api/v1/messages" && req.method === "GET") {
          const start = Number(url.searchParams.get("start") ?? 0);
          const limit = Number(url.searchParams.get("limit") ?? 50);
          const page = this.messages.slice(start, start + limit).map((m) => m.summary);
          return Response.json({
            total: this.messages.length,
            unread: this.messages.length,
            count: page.length,
            messages_count: this.messages.length,
            messages_unread: this.messages.length,
            start,
            tags: [],
            messages: page,
          });
        }
        const raw = /^\/api\/v1\/message\/([^/]+)\/raw$/.exec(path);
        if (raw && req.method === "GET") {
          const m = this.messages.find((x) => x.summary.ID === raw[1]);
          return m
            ? new Response(new Uint8Array(m.raw), { headers: { "content-type": "text/plain; charset=utf-8" } })
            : new Response("message not found\n", { status: 404 });
        }
        return new Response("404 page not found\n", { status: 404 });
      },
      websocket: {
        open: (ws) => void this.sockets.add(ws),
        close: (ws) => void this.sockets.delete(ws),
        message() {},
      },
    });
    this.port = this.server.port!;
    return this;
  }

  /** Stop, dropping every event stream. `wipe` empties it, like Mailpit restarting on a temporary database. */
  async stop(opts: { wipe?: boolean } = {}) {
    for (const ws of this.sockets) ws.close();
    this.sockets.clear();
    await this.server?.stop(true);
    this.server = null;
    if (opts.wipe) this.messages = [];
  }

  async restart(opts: { wipe?: boolean } = {}) {
    await this.stop(opts);
    this.start();
  }

  broadcast(type: string, data: unknown) {
    const text = JSON.stringify({ Type: type, Data: data });
    for (const ws of this.sockets) ws.send(text);
  }

  /** Receive a message, as if over SMTP, and announce it (unless `quiet`). */
  async receive(
    mail: Mail.Options,
    opts: { created?: Date; quiet?: boolean; username?: string; tags?: string[] } = {},
  ): Promise<Summary> {
    const built = await new MailComposer(mail).compile().build();
    const id = mailpitId();
    // Mailpit adds these, and writes Bcc into the stored source
    const bcc = addresses(mail.bcc);
    const prefix =
      (bcc.length ? `Bcc: ${bcc.map((a) => a.Address).join(", ")}\r\n` : "") +
      `Return-Path: <${addresses(mail.from as Mail.Options["to"])[0]?.Address ?? ""}>\r\n` +
      `Received: from [127.0.0.1] by fake (Mailpit) with SMTP for <${addresses(mail.to)[0]?.Address ?? ""}>\r\n`;
    const raw = new Uint8Array(Buffer.concat([Buffer.from(prefix), built]));
    const summary: Summary = {
      ID: id,
      MessageID: /^Message-ID: <([^>]+)>/im.exec(built.toString())?.[1] ?? id,
      Read: false,
      From: addresses(mail.from as Mail.Options["to"])[0] ?? { Name: "", Address: "" },
      To: addresses(mail.to),
      Cc: mail.cc ? addresses(mail.cc) : null,
      Bcc: bcc,
      ReplyTo: addresses(mail.replyTo),
      Subject: String(mail.subject ?? ""),
      Created: (opts.created ?? new Date()).toISOString(),
      Username: opts.username ?? "",
      Tags: opts.tags ?? [],
      Size: raw.byteLength,
      Attachments: mail.attachments?.length ?? 0,
      Snippet: String(mail.text ?? "").slice(0, 250),
    };
    this.messages.unshift({ summary, raw });
    if (!opts.quiet) {
      this.broadcast("new", summary);
      this.broadcast("stats", { Total: this.messages.length, Unread: this.messages.length, Version: "v1.34.1" });
    }
    return summary;
  }

  delete(id: string) {
    this.messages = this.messages.filter((m) => m.summary.ID !== id);
    this.broadcast("delete", { ID: id });
  }

  truncate() {
    this.messages = [];
    this.broadcast("truncate", null);
  }
}
