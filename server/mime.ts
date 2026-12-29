// A message's source (RFC 5322 / MIME) as the normalized message, for every way in that receives
// whole messages: the SMTP sink and Mailpit sources. The caller adds where it came from.

import PostalMime, { type Address } from "postal-mime";
import type { NewMessage } from "./message.ts";

export type ParsedMessage = Omit<
  NewMessage,
  "mailbox" | "provider" | "source" | "envelope" | "providerData"
>;

function flatten(list: Address[] | undefined): string[] {
  return (list ?? []).flatMap((a) =>
    "group" in a && a.group ? flatten(a.group) : [format(a)],
  );
}

function format(a: Address): string {
  const address = "address" in a ? (a.address ?? "") : "";
  return a.name ? `${a.name} <${address}>` : address;
}

export async function parseMime(raw: Uint8Array): Promise<ParsedMessage> {
  const parsed = await PostalMime.parse(raw);
  return {
    from: parsed.from ? format(parsed.from) : "",
    to: flatten(parsed.to),
    cc: flatten(parsed.cc),
    bcc: flatten(parsed.bcc),
    replyTo: flatten(parsed.replyTo),
    subject: parsed.subject ?? "",
    html: parsed.html ?? null,
    text: parsed.text ?? null,
    headers: parsed.headers.map((h) => ({
      name: (h as { originalKey?: string }).originalKey ?? h.key,
      value: h.value,
    })),
    messageId: parsed.messageId ?? null,
    scheduledAt: null,
    attachments: parsed.attachments.map((a) => ({
      filename: a.filename ?? null,
      contentType: a.mimeType ?? null,
      contentId: a.contentId?.replace(/^<|>$/g, "") ?? null,
      disposition: a.disposition === "inline" ? "inline" : "attachment",
      content:
        typeof a.content === "string"
          ? new TextEncoder().encode(a.content)
          : new Uint8Array(a.content),
      url: null,
    })),
    raw,
  };
}
