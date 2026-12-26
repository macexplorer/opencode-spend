# OpenCode Spend — OpenCode TUI plugin

Adds an in-app spend dashboard to OpenCode. No browser needed.

The plugin starts a small local server that reads your live quota from
`opencode.ai` and spend history from your local OpenCode database.

## Requirements

- OpenCode with TUI plugin support
- Node.js 24 or newer (`node:sqlite`)

## Install

1. Clone the repository to `~/opencode-spend` (the plugin looks for the server
   there by default):

   ```bash
   git clone https://github.com/macexplorer/opencode-spend.git ~/opencode-spend
   ```

2. Copy the plugin into OpenCode's global plugin folder:

   ```bash
   mkdir -p ~/.config/opencode/plugins/opencode-spend
   cp ~/opencode-spend/opencode-plugin/tui.tsx ~/.config/opencode/plugins/opencode-spend/tui.tsx
   ```

3. Reload OpenCode (`/reload`) or restart it.

To update later: `git -C ~/opencode-spend pull` and copy `tui.tsx` again.

## First run

Type:

```
/spend
```

You are asked only for:

1. a **name** for this dashboard
2. a **passphrase**, twice

The plugin then:

- stores the passphrase as a SHA-256 hash in `~/.config/opencode/opencode-spend.json`
- starts `~/opencode-spend/server.mjs` on `0.0.0.0:4317`
- reads the OpenCode Go API key from `~/.local/share/opencode/opencode.db`
- advertises `_opencode-spend._tcp` on the local network with
  `avahi-publish-service` when available
- opens the dashboard **inside OpenCode**

No API key is entered in the plugin.

## Commands

| Command | What it does |
|---|---|
| `/spend` | Start the server and open the in-app dashboard |
| `/spend-setup` | Change the name or passphrase |
| Command palette → *OpenCode Spend: Status* | Show server status and the passphrase fingerprint |
| Command palette → *OpenCode Spend: Stop server* | Stop the dashboard server |

On the dashboard page:

| Key | Action |
|---|---|
| `r` | Refresh |
| `o` | Open the same dashboard in the browser |
| `q` | Close the page |

## Local network access

Other devices on the same network (or a Tailscale network) can use the
dashboard by sending the passphrase as the `x-spend-token` header:

```
http://<computer-ip>:4317
x-spend-token: <passphrase>
```

Loopback requests are accepted without a token. Requests from other devices
need the passphrase. To start the server manually on `0.0.0.0` without the
plugin, run `npm run start:lan` from `~/opencode-spend`.

## Files

```
~/.config/opencode/plugins/opencode-spend/tui.tsx   plugin
~/.config/opencode/opencode-spend.json              name, passphrase hash, port, server path
~/.local/share/opencode-spend/server.log            server stdout/stderr
~/.local/share/opencode-spend/server.pid            started server PID
~/.local/share/opencode-spend/avahi.pid             Bonjour advertisement PID
```

## Security

- The passphrase is stored only as a SHA-256 hash.
- The API key never reaches `opencode-spend.json`; the server reads it from the
  local OpenCode database and keeps it in memory.
- The dashboard binds to `0.0.0.0` so devices on your network can reach it.
  Use the passphrase and treat it like a password.
- Loopback requests are exempt from the passphrase, so the in-app page and the
  local browser keep working.
- The server reads and analyses your local OpenCode database. Run it only on
  machines and networks you trust.
