import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { SettingsError } from "./sources/settings.ts";

const dir = mkdtempSync(join(tmpdir(), "devmailbox-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (json: unknown) => {
  const f = join(dir, `config-${n++}.json`);
  writeFileSync(f, JSON.stringify(json));
  return f;
};

describe("sources config", () => {
  test("defaults: no Mailpit sources, the API may add them", () => {
    expect(loadConfig(join(dir, "missing.json"), {}).sources).toEqual({
      smtp: { routes: [] },
      mailpit: [],
      api: true,
    });
  });

  test("from the config file", () => {
    const cfg = loadConfig(
      file({
        sources: {
          smtp: { routes: [{ match: "to:@ops.test", mailbox: "ops" }] },
          mailpit: [
            { name: "Hades-WS1", url: "http://hades:54324/", mailbox: "hades-ws1", pollSeconds: 10 },
            { name: "lab", url: "https://user:pw@mail.lab/mailpit", events: false, backfill: false },
          ],
          api: false,
        },
      }),
      {},
    );
    expect(cfg.sources).toEqual({
      smtp: { routes: [{ match: "to:@ops.test", mailbox: "ops" }] },
      mailpit: [
        { name: "hades-ws1", url: "http://hades:54324", mailbox: "hades-ws1", routes: [], backfill: true, events: true, pollSeconds: 10 },
        { name: "lab", url: "https://user:pw@mail.lab/mailpit", mailbox: "lab", routes: [], backfill: false, events: false, pollSeconds: 5 },
      ],
      api: false,
    });
  });

  test("DEVMAILBOX_MAILPIT as name=url pairs or JSON, replacing the file's list", () => {
    const f = file({ sources: { mailpit: [{ name: "fromfile", url: "http://x:8025" }] } });
    expect(
      loadConfig(f, { DEVMAILBOX_MAILPIT: "ws1=http://hades:54324, ws2=http://hades:54334" }).sources.mailpit.map(
        (s) => [s.name, s.url, s.mailbox],
      ),
    ).toEqual([
      ["ws1", "http://hades:54324", "ws1"],
      ["ws2", "http://hades:54334", "ws2"],
    ]);
    expect(
      loadConfig(f, { DEVMAILBOX_MAILPIT: '[{"name":"a","url":"http://a:8025","mailbox":"box"}]' }).sources.mailpit[0],
    ).toMatchObject({ name: "a", mailbox: "box" });
    expect(loadConfig(f, { DEVMAILBOX_MAILPIT: "" }).sources.mailpit).toEqual([]);
    expect(loadConfig(f, {}).sources.mailpit[0]!.name).toBe("fromfile");
    expect(loadConfig(f, { DEVMAILBOX_SOURCES_API: "off" }).sources.api).toBe(false);
  });

  test("mistakes stop the server at start, naming the setting", () => {
    const bad = (sources: unknown, env: Record<string, string> = {}) => () => loadConfig(file({ sources }), env);
    expect(bad({ mailpit: [{ name: "x" }] })).toThrow(/url/);
    expect(bad({ mailpit: [{ name: "x", url: "http://a" }, { name: "X", url: "http://b" }] })).toThrow(/two Mailpit/);
    expect(bad({ mailpit: [{ name: "x", url: "http://a", poll: 3 }] })).toThrow(/unknown setting poll/);
    expect(bad({ mailpit: [{ name: "resend", url: "http://a" }] })).toThrow(/reserved/);
    expect(bad({ smtp: { routes: [{ match: "has:html", mailbox: "x" }] } })).toThrow(/smtp\.routes\[0\]\.match/);
    expect(bad({}, { DEVMAILBOX_MAILPIT: "justaname" })).toThrow(SettingsError);
    expect(bad({}, { DEVMAILBOX_MAILPIT: "[oops" })).toThrow(/DEVMAILBOX_MAILPIT/);
  });
});
