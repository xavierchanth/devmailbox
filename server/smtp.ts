// The SMTP sink: accepts any message, AUTH LOGIN optional (any credentials; the username picks
// the mailbox, unless a route says otherwise), no TLS, no relaying. Stands in for
// Mailpit/Inbucket, e.g. for Supabase Auth.

import { SMTPServer } from "smtp-server";
import type { Mail } from "./mail.ts";
import { mailboxFromCredential, type NewMessage } from "./message.ts";
import { parseMime, type ParsedMessage } from "./mime.ts";
import { route, type CompiledRoutes } from "./sources/settings.ts";

const MAX_SIZE = 50 * 1024 * 1024;

export function toNewMessage(
  parsed: ParsedMessage,
  session: { user?: string; envelope: { from: string | null; to: string[] }; remote?: string; helo?: string },
  routes: CompiledRoutes = [],
): NewMessage {
  const m: NewMessage = {
    ...parsed,
    mailbox: mailboxFromCredential(session.user),
    provider: "smtp",
    source: "smtp",
    from: parsed.from || (session.envelope.from ?? ""),
    envelope: session.envelope,
    providerData: {
      authenticated: !!session.user,
      helo: session.helo ?? null,
      remoteAddress: session.remote ?? null,
    },
  };
  return { ...m, mailbox: route(routes, m) };
}

export interface SmtpSink {
  port: number;
  close(): Promise<void>;
}

export function startSmtp(
  mail: Mail,
  opts: { host: string; port: number; routes?: CompiledRoutes },
): Promise<SmtpSink> {
  const server = new SMTPServer({
    name: "devmailbox",
    banner: "devmailbox: dev mail sink, nothing is delivered",
    authOptional: true,
    allowInsecureAuth: true,
    // LOGIN only: Go's net/smtp (gomail, so Supabase Auth) picks PLAIN when offered, then refuses
    // to send it without TLS to anything but localhost.
    authMethods: ["LOGIN"],
    disabledCommands: ["STARTTLS"],
    size: MAX_SIZE,
    logger: false,
    onAuth(auth, _session, cb) {
      cb(null, { user: auth.username || "default" });
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("error", cb);
      stream.on("end", async () => {
        if ((stream as { sizeExceeded?: boolean }).sizeExceeded) {
          const err = new Error("Message too large") as Error & { responseCode: number };
          err.responseCode = 552;
          return cb(err);
        }
        try {
          const raw = new Uint8Array(Buffer.concat(chunks));
          const parsed = await parseMime(raw);
          const from = session.envelope.mailFrom;
          mail.ingest(
            toNewMessage(parsed, {
              user: typeof session.user === "string" ? session.user : undefined,
              envelope: {
                from: from ? from.address : null,
                to: session.envelope.rcptTo.map((r) => r.address),
              },
              remote: session.remoteAddress,
              helo: session.hostNameAppearsAs,
            }, opts.routes),
          );
          cb();
        } catch (e) {
          console.error("devmailbox: smtp:", e);
          cb(e as Error);
        }
      });
    },
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      server.on("error", (e) => console.error("devmailbox: smtp:", e));
      const addr = server.server.address();
      resolve({
        port: typeof addr === "object" && addr ? addr.port : opts.port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
