// Sources: Mailpit instances pulled in through their API and event stream (a stand-in Mailpit on a
// free port), adding them at runtime through /api/sources, routes, and the source on every message.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodemailer from "nodemailer";
import type { Running } from "../server/app.ts";
import { DEFAULTS, type Config } from "../server/config.ts";
import { mailpitSettings } from "../server/sources/settings.ts";
import { FakeMailpit } from "./fake-mailpit.ts";
import { sleep, startServer } from "./helpers.ts";

const EPOCH = "1970-01-01T00:00:00Z";

function client(server: Running) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return {
    call,
    get: async (path: string) => (await call("GET", path)).body,
    /** The newest message matching q, waiting for it. */
    wait: async (q: string, timeout = 8000, since = EPOCH) => {
      const r = await call("GET", `/api/wait?q=${encodeURIComponent(q)}&since=${since}&timeout=${timeout}`);
      if (r.status !== 200) throw new Error(`nothing matching ${q}: ${JSON.stringify(r.body)}`);
      return r.body;
    },
    count: async (q: string) =>
      (await call("GET", `/api/messages?limit=200&q=${encodeURIComponent(q)}`)).body.data.length as number,
    source: async (name: string) => (await call("GET", `/api/sources/${name}`)).body,
  };
}

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await sleep(50);
  }
}

const withSources = (over: Partial<Config["sources"]>): Partial<Config> => ({
  sources: { ...DEFAULTS.sources, ...over },
});

describe("a Mailpit source from the config", () => {
  const mailpit = new FakeMailpit();
  let server: Running;
  let api: ReturnType<typeof client>;
  let before: { html: string; old: string };

  beforeAll(async () => {
    mailpit.start();
    // already in Mailpit before devmailbox starts
    const html = await mailpit.receive({
      from: "Supabase Auth <noreply@mail.app.supabase.io>",
      to: "Dev <dev@northwind.test>",
      cc: "ops@northwind.test",
      bcc: "hidden@northwind.test",
      subject: "Confirm your signup",
      text: "Confirm: http://localhost:54321/auth/v1/verify?token=abc",
      html: '<p>Confirm your signup</p><img src="cid:logo@northwind"><a href="http://localhost:54321/auth/v1/verify?token=abc">Confirm</a>',
      headers: { "X-Workspace": "ws1" },
      attachments: [
        { filename: "terms.pdf", content: Buffer.from("%PDF-1.4 terms"), contentType: "application/pdf" },
        { filename: "logo.png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47]), cid: "logo@northwind" },
      ],
    }, { tags: ["auth"], username: "app" });
    const old = await mailpit.receive(
      { from: "a@northwind.test", to: "old@northwind.test", subject: "From two days ago", text: "old" },
      { created: new Date(Date.now() - 2 * 86_400_000) },
    );
    before = { html: html.ID, old: old.ID };
    server = await startServer(
      withSources({ mailpit: [mailpitSettings({ name: "ws1", url: mailpit.url, mailbox: "hades-ws1", pollSeconds: 3600 })] }),
    );
    api = client(server);
  });
  afterAll(async () => {
    await server.stop();
    await mailpit.stop();
  });

  test("takes in what Mailpit already holds, intact", async () => {
    const found = await api.wait("source:ws1 to:dev@northwind.test");
    const m = await api.get(`/api/messages/${found.id}`);
    expect(m).toMatchObject({
      mailbox: "hades-ws1",
      provider: "mailpit",
      source: "ws1",
      from: "Supabase Auth <noreply@mail.app.supabase.io>",
      to: ["Dev <dev@northwind.test>"],
      cc: ["ops@northwind.test"],
      bcc: ["hidden@northwind.test"],
      subject: "Confirm your signup",
      hasRaw: true,
      envelope: null,
      providerData: { mailpitUrl: mailpit.url, mailpitId: before.html, tags: ["auth"], username: "app" },
    });
    expect(m.text).toContain("token=abc");
    expect(m.html).toContain("cid:logo@northwind");
    expect(m.headers).toContainEqual({ name: "X-Workspace", value: "ws1" });
    expect(m.headers.some((h: { name: string; value: string }) => h.name === "Received" && h.value.includes("Mailpit"))).toBe(true);
    type A = { id: string; filename: string; disposition: string; contentId: string | null };
    expect(m.attachments.map((a: A) => a.filename).sort()).toEqual(["logo.png", "terms.pdf"]);
    const pdf = m.attachments.find((a: A) => a.filename === "terms.pdf");
    const logo = m.attachments.find((a: A) => a.filename === "logo.png");
    expect(logo).toMatchObject({ disposition: "inline", contentId: "logo@northwind" });
    const download = await fetch(`${server.url}/api/messages/${m.id}/attachments/${pdf.id}`);
    expect(await download.text()).toBe("%PDF-1.4 terms");
    // the inline image resolves in the sandboxed HTML
    const html = await (await fetch(`${server.url}/api/messages/${m.id}/html`)).text();
    expect(html).toContain(`/api/messages/${m.id}/attachments/${logo.id}`);
    const raw = await (await fetch(`${server.url}/api/messages/${m.id}/raw`)).text();
    expect(raw).toContain("Bcc: hidden@northwind.test");
    // codes and links work as for any mail
    const x = await api.get(`/api/messages/${m.id}/extract`);
    expect(x.link).toBe("http://localhost:54321/auth/v1/verify?token=abc");
  });

  test("old mail keeps the time Mailpit got it", async () => {
    const m = await api.wait("source:ws1 to:old@northwind.test");
    expect(m.createdAt).toBe(mailpit.messages.find((x) => x.summary.ID === before.old)!.summary.Created);
  });

  test("new mail comes through the event stream, stamped with devmailbox's clock", async () => {
    await until(() => api.source("ws1"), (s) => s.status.state === "live");
    const since = new Date().toISOString();
    // a Mailpit clock running a minute behind
    await mailpit.receive(
      { from: "auth@northwind.test", to: "live@northwind.test", subject: "Your code", text: "Your code is 552910" },
      { created: new Date(Date.now() - 50_000) },
    );
    // polling is hourly here, so only the event stream can deliver it this fast
    const m = await api.wait("to:live@northwind.test", 3000, since);
    expect(m.source).toBe("ws1");
    expect(Date.parse(m.createdAt)).toBeGreaterThanOrEqual(Date.parse(since));
    expect(m.code).toBeUndefined(); // /api/wait returns the message; MCP adds the code
  });

  test("no duplicates: repeated events and reconciles", async () => {
    const n = await api.count("source:ws1");
    const first = mailpit.messages[0]!.summary;
    mailpit.broadcast("new", first);
    mailpit.broadcast("new", first);
    await Promise.all([server.sources.syncAll(), server.sources.syncAll()]);
    await sleep(200);
    expect(await api.count("source:ws1")).toBe(n);
  });

  test("mail deleted here stays deleted", async () => {
    const m = await api.wait("to:old@northwind.test");
    await api.call("DELETE", `/api/messages/${m.id}`);
    await server.sources.syncAll();
    expect(await api.count("to:old@northwind.test")).toBe(0);
    // and a cleared mailbox stays cleared
    const n = await api.count("mailbox:hades-ws1");
    await api.call("DELETE", "/api/mailboxes/hades-ws1");
    await server.sources.syncAll();
    expect(await api.count("mailbox:hades-ws1")).toBe(0);
    expect(n).toBeGreaterThan(0);
  });

  test("mail deleted in Mailpit stays here, and Mailpit's id is forgotten", async () => {
    const since = new Date().toISOString();
    const s = await mailpit.receive({ from: "a@northwind.test", to: "keep@northwind.test", subject: "Keep me", text: "x" });
    const m = await api.wait("to:keep@northwind.test", 3000, since);
    mailpit.delete(s.ID);
    await server.sources.syncAll();
    expect(server.mail.store.hasSourceItem("ws1", s.ID)).toBe(false);
    expect((await api.call("GET", `/api/messages/${m.id}`)).status).toBe(200);
  });

  test("a Mailpit restart: the stream reconnects and only new mail comes in", async () => {
    const n = await api.count("source:ws1");
    await mailpit.stop({ wipe: true });
    const down = await until(() => api.source("ws1"), (s) => s.status.state === "error");
    expect(down.status.error).toBeTruthy();
    mailpit.start();
    await until(() => api.source("ws1"), (s) => s.status.state === "live", 10_000);
    const since = new Date().toISOString();
    await mailpit.receive({ from: "a@northwind.test", to: "after@northwind.test", subject: "After the restart", text: "x" });
    await api.wait("to:after@northwind.test", 3000, since);
    expect(await api.count("source:ws1")).toBe(n + 1);
  });

  test("listed with the built-in sources", async () => {
    const { data } = await api.get("/api/sources");
    expect(data.map((s: { name: string }) => s.name)).toEqual(["smtp", "resend", "ws1"]);
    const ws1 = data[2];
    expect(ws1).toMatchObject({
      kind: "mailpit",
      definedIn: "config",
      mailbox: "hades-ws1",
      url: mailpit.url,
      settings: { backfill: true, events: true, pollSeconds: 3600 },
      status: { state: "live", error: null },
    });
    expect(ws1.messages).toBe(await api.count("source:ws1"));
    expect(data[0]).toMatchObject({ kind: "smtp", definedIn: "builtin", mailbox: null, status: { state: "listening" } });
    // a config source can't be changed or removed through the API
    expect((await api.call("DELETE", "/api/sources/ws1")).status).toBe(409);
    expect((await api.call("PUT", "/api/sources/ws1", { url: mailpit.url })).status).toBe(409);
    expect((await api.call("DELETE", "/api/sources/smtp")).status).toBe(409);
  });
});

describe("Mailpit sources added through /api/sources", () => {
  const mailpit = new FakeMailpit({ webroot: "/mailpit" });
  const other = new FakeMailpit();
  let dir: string;
  let server: Running;
  let api: ReturnType<typeof client>;

  beforeAll(async () => {
    mailpit.start();
    other.start();
    dir = mkdtempSync(join(tmpdir(), "devmailbox-sources-"));
    server = await startServer({ dataDir: dir });
    api = client(server);
  });
  afterAll(async () => {
    await server.stop();
    await mailpit.stop();
    await other.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("PUT adds one, under a webroot, into its mailbox", async () => {
    await mailpit.receive({ from: "a@northwind.test", to: "ws2@northwind.test", subject: "Before", text: "x" });
    const put = await api.call("PUT", "/api/sources/WS2", { url: `${mailpit.url}/`, mailbox: "hades-ws2" });
    expect(put.status).toBe(201);
    expect(put.body).toMatchObject({ name: "ws2", definedIn: "api", mailbox: "hades-ws2", url: mailpit.url });
    const m = await api.wait("to:ws2@northwind.test");
    expect(m).toMatchObject({ source: "ws2", mailbox: "hades-ws2" });
    // the same again changes nothing
    const again = await api.call("PUT", "/api/sources/ws2", { url: mailpit.url, mailbox: "hades-ws2" });
    expect(again.status).toBe(200);
    await server.sources.syncAll();
    expect(await api.count("source:ws2")).toBe(1);
  });

  test("bad requests", async () => {
    const bad = async (name: string, body: unknown) => {
      const r = await api.call("PUT", `/api/sources/${name}`, body);
      expect(r.status).toBe(400);
      return r.body.error.message as string;
    };
    expect(await bad("x", { url: "ftp://mailpit" })).toContain("url");
    expect(await bad("x", { url: "not a url" })).toContain("url");
    expect(await bad("smtp", { url: mailpit.url })).toContain("reserved");
    expect(await bad("has space", { url: mailpit.url })).toContain("source name");
    expect(await bad("x", { url: mailpit.url, routes: [{ match: "after:soon", mailbox: "x" }] })).toContain("routes[0].match");
    expect(await bad("x", { url: mailpit.url, pollSeconds: 0 })).toContain("pollSeconds");
    expect(await bad("x", { kind: "imap", url: mailpit.url })).toBeTruthy();
    expect((await api.call("DELETE", "/api/sources/nope")).status).toBe(404);
    expect((await api.call("GET", "/api/sources/nope")).status).toBe(404);
  });

  test("routes pick the mailbox; backfill off skips what's already there", async () => {
    await other.receive({ from: "a@northwind.test", to: "skipped@ops.test", subject: "Already there", text: "x" });
    const put = await api.call("PUT", "/api/sources/routed", {
      url: other.url,
      backfill: false,
      routes: [
        { match: "to:@ops.test", mailbox: "Ops Team" },
        { match: 'subject:"invoice"', mailbox: "billing" },
      ],
    });
    expect(put.status).toBe(201);
    expect(put.body.mailbox).toBe("routed");
    expect(put.body.routes[0].mailbox).toBe("Ops-Team");
    await until(() => api.source("routed"), (s) => s.status.state === "live");
    const since = new Date().toISOString();
    await other.receive({ from: "a@northwind.test", to: "dev@ops.test", subject: "Hi", text: "x" });
    await other.receive({ from: "a@northwind.test", to: "dev@northwind.test", subject: "Your invoice", text: "x" });
    await other.receive({ from: "a@northwind.test", to: "dev@northwind.test", subject: "Anything else", text: "x" });
    expect((await api.wait("to:dev@ops.test", 3000, since)).mailbox).toBe("Ops-Team");
    expect((await api.wait("subject:invoice", 3000, since)).mailbox).toBe("billing");
    expect((await api.wait('subject:"anything else"', 3000, since)).mailbox).toBe("routed");
    expect(await api.count("to:skipped@ops.test")).toBe(0);
  });

  test("kept across a restart of devmailbox", async () => {
    await server.stop();
    server = await startServer({ dataDir: dir });
    api = client(server);
    const s = await until(() => api.source("ws2"), (s) => s?.status?.state === "live");
    expect(s).toMatchObject({ definedIn: "api", mailbox: "hades-ws2" });
    const since = new Date().toISOString();
    await mailpit.receive({ from: "a@northwind.test", to: "ws2@northwind.test", subject: "After", text: "x" });
    await api.wait("subject:after source:ws2", 3000, since);
    // nothing came in twice
    expect(await api.count("source:ws2")).toBe(2);
  });

  test("DELETE stops it and keeps its mail", async () => {
    expect((await api.call("DELETE", "/api/sources/ws2")).body).toEqual({ deleted: true });
    expect((await api.call("GET", "/api/sources/ws2")).status).toBe(404);
    await until(() => mailpit.connections, (n) => n === 0);
    expect(mailpit.connections).toBe(0);
    expect(await api.count("source:ws2")).toBe(2);
  });

  test("source changes show up as events", async () => {
    const res = await fetch(`${server.url}/api/events`);
    const reader = res.body!.getReader();
    await api.call("PUT", "/api/sources/evt", { url: other.url, backfill: false });
    let text = "";
    const end = Date.now() + 3000;
    while (!text.includes("source.changed") && Date.now() < end)
      text += new TextDecoder().decode((await reader.read()).value);
    void reader.cancel();
    expect(text).toContain('"source":"evt"');
    await api.call("DELETE", "/api/sources/evt");
  });
});

describe("Mailpit source settings", () => {
  test("polling only, with basic auth", async () => {
    const mailpit = new FakeMailpit({ auth: { user: "dev", pass: "s3cret" } }).start();
    const url = mailpit.url.replace("http://", "http://dev:s3cret@");
    const server = await startServer(
      withSources({ mailpit: [mailpitSettings({ name: "polled", url, events: false, pollSeconds: 1 })] }),
    );
    try {
      const api = client(server);
      await mailpit.receive({ from: "a@northwind.test", to: "polled@northwind.test", subject: "Polled", text: "x" });
      const m = await api.wait("to:polled@northwind.test", 4000);
      expect(m).toMatchObject({ source: "polled", mailbox: "polled" });
      const s = await api.source("polled");
      expect(s.url).toBe(mailpit.url); // no credentials
      expect(s.status.state).toBe("polling");
      expect(mailpit.connections).toBe(0);
      expect(mailpit.requests.some((r) => r.includes("/api/events"))).toBe(false);
    } finally {
      await server.stop();
      await mailpit.stop();
    }
  });

  test("wrong credentials and unreachable Mailpits report an error and don't stop the server", async () => {
    const mailpit = new FakeMailpit({ auth: { user: "dev", pass: "s3cret" } }).start();
    const server = await startServer(
      withSources({
        mailpit: [
          mailpitSettings({ name: "noauth", url: mailpit.url, events: false }),
          mailpitSettings({ name: "down", url: "http://127.0.0.1:9", events: false }),
        ],
      }),
    );
    try {
      const api = client(server);
      const noauth = await until(() => api.source("noauth"), (s) => s.status.state === "error");
      expect(noauth.status.error).toContain("401");
      const down = await until(() => api.source("down"), (s) => s.status.state === "error");
      expect(down.status.error).toBeTruthy();
      expect((await api.call("GET", "/api/health")).status).toBe(200);
    } finally {
      await server.stop();
      await mailpit.stop();
    }
  });

  test("adding through the API can be turned off", async () => {
    const server = await startServer(withSources({ api: false }));
    try {
      const r = await client(server).call("PUT", "/api/sources/x", { url: "http://127.0.0.1:9" });
      expect(r.status).toBe(403);
    } finally {
      await server.stop();
    }
  });
});

describe("SMTP routes", () => {
  let server: Running;
  beforeAll(async () => {
    server = await startServer(
      withSources({
        smtp: {
          routes: [
            { match: "to:@ops.test", mailbox: "ops" },
            { match: "mailbox:default from:@supabase.io", mailbox: "supabase" },
          ],
        },
      }),
    );
  });
  afterAll(() => server.stop());

  test("the first matching route wins; mailbox: tests the username's mailbox", async () => {
    const api = client(server);
    const send = (to: string, from: string, user?: string) =>
      nodemailer
        .createTransport({
          host: "127.0.0.1",
          port: server.smtpPort!,
          secure: false,
          ignoreTLS: true,
          auth: user ? { user, pass: "x" } : undefined,
        })
        .sendMail({ from, to, subject: `to ${to}`, text: "x" });
    await send("a@ops.test", "x@northwind.test", "slot3");
    await send("b@northwind.test", "auth@supabase.io");
    await send("c@northwind.test", "auth@supabase.io", "slot3");
    expect((await api.wait("to:a@ops.test")).mailbox).toBe("ops");
    expect((await api.wait("to:b@northwind.test")).mailbox).toBe("supabase");
    expect((await api.wait("to:c@northwind.test")).mailbox).toBe("slot3");
    expect((await api.wait("to:c@northwind.test")).source).toBe("smtp");
    const smtp = await api.source("smtp");
    expect(smtp.routes).toHaveLength(2);
  });
});
