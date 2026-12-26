# OpenCode Spend

A local dashboard for your OpenCode API key: live 5-hour / weekly / monthly quota from
`opencode.ai`, plus exact cost history from the OpenCode database on this machine.

![no build step](https://img.shields.io/badge/deps-none-5eead4) ![node >=24](https://img.shields.io/badge/node-%3E%3D24-7c9cff)

Requires Node 24+ (uses the built-in `node:sqlite` module).

## Run it

Requires [Node.js](https://nodejs.org) 24 or newer.

```bash
git clone https://github.com/macexplorer/opencode-spend.git ~/opencode-spend
cd ~/opencode-spend
npm start
```

Open **http://127.0.0.1:4317**, paste your OpenCode API key (`oc_...`) and hit **Connect**.

No dependencies, no build step, no cloud. The server binds to `127.0.0.1` by default.

To expose the dashboard to other devices on your network, start it with
`npm run start:lan` (`HOST=0.0.0.0`). Loopback requests stay open; other devices
must send the passphrase as the `x-spend-token` header.

## OpenCode plugin

The dashboard also runs **inside OpenCode** as a TUI plugin. Run `/spend` in
OpenCode; on first use it asks only for a name and a passphrase, starts the
server, reads the OpenCode Go key from the local database, advertises the
server on the local network, and opens the dashboard in a TUI page.

```bash
mkdir -p ~/.config/opencode/plugins/opencode-spend
cp ~/opencode-spend/opencode-plugin/tui.tsx ~/.config/opencode/plugins/opencode-spend/tui.tsx
```

Then `/reload` (or restart OpenCode) and run `/spend`. See
[`opencode-plugin/README.md`](opencode-plugin/README.md) for commands, files
and the LAN passphrase.

## What it shows

**Live quota** — read from the official endpoint:

```
GET https://opencode.ai/zen/go/v1/usage
Authorization: Bearer oc_...
```

The API returns percentages for the three Go limits (`rolling`, `weekly`, `monthly`).
Because it does not return dollars, the dashboard multiplies each percentage by an
editable plan limit to estimate spend. Defaults are the Go plan windows
(`$12` / `$30` / `$60`); change them in **Plan limits** if you are on Go Plus/Teams.

**Local history** — read directly from:

```
~/.local/share/opencode/opencode.db
```

The dashboard understands both OpenCode storage formats:

- `session_v2` + `session_message` (current)
- `message` + `part` + `session` (legacy)

It merges them without double-counting, so newer conversations that only exist in
`session_v2` show up too. Each assistant message stores provider, model and the full
token breakdown, which gives exact spend by day, model and session.

**Forks are one conversation.** OpenCode forks copy their parent's messages with new
IDs but identical timestamps and JSON. The dashboard follows `fork_session_id` to the
top-most session, counts each copied message once, and shows the tree as a single
session with a fork count. Opening a fork ID returns the combined tree timeline.

### Estimated cost for newer sessions

OpenCode stopped writing a per-message `cost` on **Oct 30, 2026 at 10:47**. Every
assistant message after that point has `cost: 0`, even when it used a paid model — which
is also why newer sessions show no cost inside OpenCode itself.

The dashboard detects this and reconstructs the missing cost from:

```
input × input price
+ (output + reasoning) × output price
+ cache read × cache-read price
+ cache write × cache-write price
```

Pricing is fetched from `opencode.ai/zen/go/v1/models` and `opencode.ai/zen/v1/models`
and cached for six hours (with a built-in fallback table). This formula was verified
against the last messages that still had a recorded cost, and matches them exactly.

Amounts reconstructed this way are prefixed with `~` and labelled **estimated**, so they
are never confused with OpenCode-recorded cost. The CSV includes both
`recorded_cost_usd` and `estimated_cost_usd` columns.

The live quota panel is scoped to the **pasted API key**. The local history covers every
session in this machine's database, which may include other keys, workspaces or
machines' imports — so the two totals can legitimately differ.

**Search & analyze conversations** — the Conversations panel searches every session:

- Fast mode searches **titles and user prompts** (typically <100 ms).
- **Deep search** also scans assistant replies, reasoning and tool calls.
- Results show a matching snippet, cost, token count, provider and top model.
- Click a result (or any row in **Top sessions**) to open the analysis drawer with:
  recorded cost, token totals, cache-hit rate, cost/usage by model, tool call counts,
  activity by hour, the most expensive steps, and the full message timeline.

This is useful for conversations that never appear in "Top sessions" because they ran
on free models or were covered by a Go subscription. Example: a 330-message
`ASUS VivoBook Hackintosh compatibility` conversation with $0 recorded cost still shows
its 56.8M tokens and 246 tool calls.

## Privacy

- The key is kept in this browser's `localStorage` only if **Remember this key** is checked.
- The key is sent to this local server, which forwards it only to `opencode.ai`.
- It is never written to disk by the server and never logged.
- Spend history never leaves your machine.

## Configuration

| Variable      | Default                                        | Purpose                    |
| ------------- | ---------------------------------------------- | -------------------------- |
| `PORT`        | `4317`                                         | HTTP port                  |
| `HOST`        | `127.0.0.1`                                    | Bind address               |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db`          | Path to the OpenCode DB    |
| `OPENCODE_USAGE_URL` | `https://opencode.ai/zen/go/v1/usage`   | Override the usage endpoint (testing/proxy) |

```bash
PORT=8080 OPENCODE_DB=/path/to/opencode.db npm start
```

## Notes

- Only the current quota windows exist in the public API. OpenCode does not expose
  historical usage through the API key (tracked upstream in
  [anomalyco/opencode#43983](https://github.com/anomalyco/opencode/issues/43983)).
  That is why history comes from the local DB.
- If the DB is not available the quota panel still works; the history section explains
  what is missing.
- The live quota is scoped to the pasted API key. Local history covers every session in
  this machine's database, which may include other keys or workspaces.
- The CSV export lives at `/api/export.csv?days=30&provider=opencode`.
- Conversation APIs: `/api/conversations?q=vivobook&provider=opencode&deep=0` and
  `/api/conversations/:sessionId`.

## License

**PolyForm Noncommercial 1.0.0** — see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
Copyright © 2026 macexplorer.

You may use, modify and share this code for any **noncommercial** purpose.
You may **not sell it or use it commercially** without a separate license from
the author. If you share a copy or a modified version, you must include the
license terms and the `Required Notice:` line from `NOTICE` (credit to
macexplorer), and you may not add further restrictions.

This is a source-available license, not an OSI-approved open-source license:
the OSI definition does not allow restrictions on commercial use. The software
comes with no warranty.
