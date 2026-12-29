# devmailbox

A self-contained dev mailbox for replicated dev environments. Apps send transactional email
(sign-in codes, magic links, invites) to devmailbox instead of a real provider, and nothing is
delivered. People read it in a dashboard; agents read it through an HTTP API and an MCP server,
and can wait for an email and take its one-time code or verification link.

Mail comes in from **sources**:

- **A Resend-compatible API** at `/resend`: point the Resend SDK (or any HTTP client) at it.
- **An SMTP sink**: for stacks like Supabase Auth that send over SMTP.
- **Mailpit instances**: devmailbox copies in the mail that lands in any number of Mailpits it
  doesn't receive directly (Supabase's bundled one, say), as it arrives.

One port serves everything: the dashboard at `/`, the API at `/api`, MCP at `/mcp` and the
provider APIs at `/<provider>`.

devmailbox is not affiliated with or endorsed by Resend.

## Run it

```sh
bun install
just build-web        # the dashboard; without it, / just shows how to connect
just serve            # HTTP on :7430, SMTP on :2525
```

Or as one binary with the dashboard inside (`just compile`, then `dist/devmailbox serve`), or a container
(`podman compose -f service/compose.yaml up -d --build`). `devmailbox doctor` checks the setup.

## Send mail to it

**Resend.** Change the base URL; any API key works:

```sh
RESEND_BASE_URL=http://localhost:7430/resend
RESEND_API_KEY=re_slot3          # the part after re_ names the mailbox
```

Supported: `POST /emails`, `POST /emails/batch` (strict and permissive validation),
`GET /emails`, `GET /emails/:id`, `PATCH /emails/:id`, `POST /emails/:id/cancel` and the
attachment endpoints, with Resend's request and response shapes, error bodies and
`Idempotency-Key` handling. Scheduled emails show up straight away, marked as scheduled.
Hosted templates can't be rendered; their id and variables are stored and shown instead.
Tested against the Node SDK (`resend` 6.38); other SDKs work if they append paths to the base
URL the same way.

**SMTP.** Host `localhost`, port `2525`, no TLS. Authentication (`AUTH LOGIN`) is optional and any
credentials work; the username names the mailbox. Only LOGIN is offered because clients built on
Go's `net/smtp`, Supabase Auth among them, pick PLAIN when they see it and then refuse to send it
without TLS.

**Mailpit.** devmailbox follows each Mailpit's event stream (the websocket its own UI uses) and
copies every new message in, fetched as its original source, so bodies, HTML, attachments and
headers arrive as Mailpit got them. It also reconciles against Mailpit's message list whenever the
stream (re)connects and on a timer, and polls every `pollSeconds` when events are off or the
stream is down, so a restart of either side loses nothing. Each Mailpit message comes in once:
repeated events, restarts and re-listings don't duplicate it, and mail you delete in devmailbox
(or that retention removes) stays deleted. Mail deleted in Mailpit stays in devmailbox. Mail
Mailpit received more than a minute before devmailbox saw it keeps Mailpit's time; fresher mail is
stamped with devmailbox's clock, so `since` from `mark_time` works whatever Mailpit's clock says.

Add a Mailpit in the config file, with `DEVMAILBOX_MAILPIT`, or at runtime:

```sh
curl -X PUT http://localhost:7430/api/sources/ws1 -H 'content-type: application/json' \
  -d '{"url": "http://localhost:54324", "mailbox": "hades-ws1"}'
curl -X DELETE http://localhost:7430/api/sources/ws1     # stop; its mail stays
```

| Setting | Default | |
|---|---|---|
| `name` | required | Names the source (`source:ws1`); a-z, 0-9, `.`, `_`, `-` |
| `url` | required | Mailpit's web address, with its `--webroot` if any. Credentials in it (`http://user:pass@host`) are sent as basic auth |
| `mailbox` | the name | Where its mail goes |
| `routes` | `[]` | See below |
| `backfill` | `true` | Take in what Mailpit already holds when first reached |
| `events` | `true` | Follow the event stream; `false` polls only |
| `pollSeconds` | `5` | Polling interval while events are off or the stream is down |

Sources added through the API are kept across restarts; a source in the config file can't be
changed through it. `PUT` doesn't need Mailpit to be up yet: `GET /api/sources` shows each source's
state (`live`, `polling`, `error` with the reason).

**Routes.** The SMTP sink and Mailpit sources take `routes`: search queries checked in order,
the first match picking the mailbox, before the source's own rule (the SMTP username, or the
Mailpit source's mailbox). `mailbox:` in a route tests that rule's mailbox.

```json
"routes": [{ "match": "to:@ops.test", "mailbox": "ops" }, { "match": "mailbox:default from:@supabase.io", "mailbox": "supabase" }]
```

The Resend API has no routes: its reads are scoped to the API key's mailbox, like an account.

## Read it

Mail is grouped into **mailboxes**: one per Resend API key or SMTP username, else `default`, and
one per Mailpit source (or as routes say), so one shared server can serve many workspaces. Every
message also records its **source**: `smtp`, `resend` or a Mailpit source's name. Reading is unified: search across every mailbox.

```
to:dev@northwind.test from:supabase subject:"confirm" mailbox:slot3 source:smtp has:attachment magic link
```

`to:`/`from:`/`subject:` and bare words match substrings, ignoring case; a complete address
matches only that address. Repeating a key ORs; different keys AND. Also `provider:`
(`resend`, `smtp`, `mailpit`), `after:` and `before:`.

**Dashboard** at `/`: mailboxes and sources (with each source's state), the unified inbox with live updates, and each message with
its code and verification link ready to copy, its HTML (sandboxed), text, headers, source and
attachments, and a link back to Mailpit for mail copied from one. The search box takes the query
language above; the sidebar picks a mailbox or a source. The
view is kept in the URL, so a filtered inbox or a message can be bookmarked. **Connect** shows the
settings for apps and agents. In browsers with WebMCP, the page also offers read-only tools.

**HTTP API** (`/api`, documented at `/api/openapi.json`):

| Endpoint | |
|---|---|
| `GET /api/messages?q=&limit=&cursor=` | Search, newest first |
| `GET /api/messages/:id` | The full message |
| `GET /api/messages/:id/html` | HTML body, sandboxed (see below) |
| `GET /api/messages/:id/raw` | Original source (SMTP) |
| `GET /api/messages/:id/attachments/:aid` | An attachment, as a download |
| `GET /api/messages/:id/extract` | One-time codes and links, best first |
| `GET /api/wait?q=&since=&timeout=` | Long-poll for a matching message; 408 on timeout |
| `GET /api/events?q=` | Server-Sent Events: new and deleted mail, source changes |
| `GET /api/mailboxes`, `DELETE /api/mailboxes/:name` | Mailboxes |
| `GET /api/sources`, `GET /api/sources/:name` | Sources and their state |
| `PUT /api/sources/:name`, `DELETE /api/sources/:name` | Add, change or remove a Mailpit source |
| `DELETE /api/messages/:id` | Delete a message |
| `GET /api/info`, `GET /api/health` | Settings for senders and agents; liveness |

**MCP** for agents:

```sh
claude mcp add --transport http devmailbox http://localhost:7430/mcp
```

Tools: `mark_time`, `wait_for_message`, `extract_code`, `extract_links`, `list_messages`,
`get_message`, `list_mailboxes`, `list_sources`, `delete_message`, `clear_mailbox`. Install
[`skill/SKILL.md`](skill/SKILL.md) as a skill too; it teaches the workflow.

## Safety

There's no authentication: it's for dev environments. Instead:

- It listens on `127.0.0.1` unless you set `host` (`DEVMAILBOX_HOST=0.0.0.0`). Anyone who can
  reach the port can read the mail, which includes live sign-in links.
- It answers only to known host names (localhost, IP addresses, this machine's name,
  `host.docker.internal`, and `allowedHosts`), which stops DNS rebinding.
- Browsers can't make cross-site requests that change anything.
- Email content is untrusted. HTML is served under a `sandbox` CSP with no scripts, no forms and
  no remote content (remote images only with `?remote=1`), and attachments always download. The
  dashboard frames it in a sandboxed iframe and runs under its own CSP (`script-src 'self'`).
- It makes outbound connections only to the Mailpit sources it's given, reading their mail
  (`GET` requests and their event stream): no relaying, no webhooks, and attachment URLs are
  recorded, not fetched. Anyone who can reach the API can add a Mailpit source, so it will make
  those requests to an address they choose; set `sources.api` to `false`
  (`DEVMAILBOX_SOURCES_API=off`) to allow config file sources only.

## Configuration

Everything works without a config file. To change the defaults, copy
[`service/config.example.json`](service/config.example.json) to
`~/.config/devmailbox/config.json`.

| Key | Default | Environment |
|---|---|---|
| `host` | `127.0.0.1` | `DEVMAILBOX_HOST` |
| `port` | `7430` | `DEVMAILBOX_PORT` |
| `smtpPort` | `2525` (`null` turns SMTP off) | `DEVMAILBOX_SMTP_PORT` (`off`) |
| `dataDir` | `~/.local/state/devmailbox` | `DEVMAILBOX_DATA_DIR` |
| `allowedHosts` | `[]` (`["*"]` turns the check off) | `DEVMAILBOX_ALLOWED_HOSTS` (comma-separated) |
| `baseUrl` | none: the request's own address | `DEVMAILBOX_BASE_URL` |
| `retention.maxMessagesPerMailbox` | `500` | `DEVMAILBOX_MAX_MESSAGES` |
| `retention.maxAgeHours` | `72` | `DEVMAILBOX_MAX_AGE_HOURS` |
| `sources.mailpit` | `[]`: Mailpits to pull from (settings above) | `DEVMAILBOX_MAILPIT`: `name=url` pairs (comma-separated, each into the mailbox of its name) or a JSON list |
| `sources.smtp.routes` | `[]` | |
| `sources.api` | `true`: sources can be added through `/api/sources` | `DEVMAILBOX_SOURCES_API` (`off`) |

`DEVMAILBOX_CONFIG` points at a different config file. [`service/`](service/) has a systemd user
unit, a launchd plist and the container files.

## Development

```sh
just dev          # server, restarting on changes
just dev-web      # dashboard with hot reload, proxying to `just dev`
just test         # everything, end to end; no external services
just check        # typecheck, test and build the dashboard, as CI does
```

The server is in `server/` (Bun, Hono, `bun:sqlite`, the MCP SDK) and the dashboard in `web/`
(React, Vite, Tailwind and a shadcn-style UI kit on Base UI; `#design-system` shows the kit). See
[AGENTS.md](AGENTS.md) for how it fits together.

## License

MIT. See [LICENSE](LICENSE).
