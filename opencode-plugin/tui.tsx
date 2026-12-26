/*
 * OpenCode Spend — OpenCode TUI plugin
 *
 * /spend opens a dashboard page inside OpenCode. On first use it asks for a
 * name and a passphrase, starts the local server, and reads the OpenCode API
 * key from the local OpenCode database.
 */
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show, createSignal, onMount } from "solid-js"
import { spawn, execFileSync } from "node:child_process"
import { existsSync, openSync, closeSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const HOME = homedir()
const CONFIG_PATH = join(HOME, ".config/opencode/opencode-spend.json")
const STATE_DIR = join(HOME, ".local/share/opencode-spend")
const LOG_PATH = join(STATE_DIR, "server.log")
const PID_PATH = join(STATE_DIR, "server.pid")
const AVAHI_PID_PATH = join(STATE_DIR, "avahi.pid")
const DEFAULT_SERVER = join(HOME, "opencode-spend/server.mjs")
const DEFAULT_PORT = 4317

const BLUE = "#7c9cff"
const VIOLET = "#b18cff"
const GREEN = "#6ee7a8"
const AMBER = "#ffb454"
const RED = "#ff6b6b"
const MUTED = "#8b93a7"
const DIM = "#5b6275"

type SpendConfig = {
  name: string
  passphraseHash: string
  port: number
  serverPath: string
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const baseURL = (port: number) => `http://127.0.0.1:${port}`

const money = (value: number) => {
  const n = Number(value) || 0
  return n !== 0 && Math.abs(n) < 1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`
}

const tokens = (value: number) => {
  const n = Number(value) || 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`
  return String(n)
}

const percentBar = (percent: number) => {
  const value = Math.max(0, Math.min(100, Number(percent) || 0))
  const filled = Math.round(value / 10)
  return "█".repeat(filled) + "░".repeat(10 - filled)
}

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value

async function loadConfig(): Promise<SpendConfig | null> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8")
    const data = JSON.parse(raw)
    if (!data?.name || !data?.passphraseHash) return null
    return {
      name: String(data.name),
      passphraseHash: String(data.passphraseHash),
      port: Number(data.port) || DEFAULT_PORT,
      serverPath: String(data.serverPath || DEFAULT_SERVER),
    }
  } catch {
    return null
  }
}

async function saveConfig(config: SpendConfig) {
  await mkdir(join(HOME, ".config/opencode"), { recursive: true })
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8")
  try {
    await chmod(CONFIG_PATH, 0o600)
  } catch {
    /* best effort */
  }
}

async function serverInfo(port: number): Promise<any | null> {
  try {
    const response = await fetch(`${baseURL(port)}/api/config`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500),
    })
    if (!response.ok) return null
    return await response.json()
  } catch {
    return null
  }
}

function pidAlive(path: string): boolean {
  try {
    if (!existsSync(path)) return false
    const pid = Number(readFileSync(path, "utf8").trim())
    if (!pid) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function stopAdvertisement() {
  try {
    if (existsSync(AVAHI_PID_PATH)) {
      const pid = Number(readFileSync(AVAHI_PID_PATH, "utf8").trim())
      if (pid > 0) process.kill(pid, "SIGTERM")
    }
  } catch {
    /* already gone */
  }
  try {
    writeFileSync(AVAHI_PID_PATH, "")
  } catch {
    /* ignore */
  }
}

function startAdvertisement(config: SpendConfig) {
  if (pidAlive(AVAHI_PID_PATH)) return
  try {
    const child = spawn(
      "avahi-publish-service",
      ["--no-reverse", `OpenCode Spend - ${config.name}`, "_opencode-spend._tcp", String(config.port)],
      { detached: true, stdio: "ignore" },
    )
    child.unref()
    if (child.pid) writeFileSync(AVAHI_PID_PATH, `${child.pid}\n`, "utf8")
  } catch {
    /* Bonjour discovery is optional */
  }
}

function stopServer(port: number) {
  stopAdvertisement()
  try {
    if (existsSync(PID_PATH)) {
      const pid = Number(readFileSync(PID_PATH, "utf8").trim())
      if (pid > 0) process.kill(pid, "SIGTERM")
      writeFileSync(PID_PATH, "")
    }
  } catch {
    /* already gone */
  }

  try {
    const pids = execFileSync("lsof", ["-t", `-i:${port}`], { encoding: "utf8" })
      .split(/\s+/)
      .filter(Boolean)
    for (const pid of pids) {
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        if (cmdline.includes("opencode-spend") && cmdline.includes("server.mjs")) {
          process.kill(Number(pid), "SIGTERM")
        }
      } catch {
        /* not ours or no /proc */
      }
    }
  } catch {
    /* lsof may not be installed */
  }
}

async function waitForServer(config: SpendConfig): Promise<any> {
  const fingerprint = config.passphraseHash.slice(0, 12)
  for (let attempt = 0; attempt < 30; attempt++) {
    const info = await serverInfo(config.port)
    if (info?.ok && info.tokenFingerprint === fingerprint && info.name === config.name) {
      return info
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Server did not start. See ${LOG_PATH}`)
}

async function ensureServer(config: SpendConfig): Promise<any> {
  const current = await serverInfo(config.port)
  const fingerprint = config.passphraseHash.slice(0, 12)

  if (current?.ok && current.tokenFingerprint === fingerprint && current.name === config.name) {
    startAdvertisement(config)
    return current
  }

  if (current) stopServer(config.port)
  await mkdir(STATE_DIR, { recursive: true })

  if (!existsSync(config.serverPath)) {
    throw new Error(`Server not found at ${config.serverPath}`)
  }

  const log = openSync(LOG_PATH, "a")
  const command = process.env.OPENCODE_SPEND_NODE || "node"
  const child = spawn(command, [config.serverPath], {
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: String(config.port),
      OPENCODE_SPEND_NAME: config.name,
      OPENCODE_SPEND_TOKEN_SHA256: config.passphraseHash,
      OPENCODE_SPEND_AUTO_KEY: "1",
    },
  })
  child.unref()
  closeSync(log)

  if (child.pid) writeFileSync(PID_PATH, `${child.pid}\n`, "utf8")
  const info = await waitForServer(config)
  startAdvertisement(config)
  return info
}

function openURL(url: string) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open"
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url]
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.unref()
  } catch {
    /* shown in the UI instead */
  }
}

async function runWizard(context: any, existing?: SpendConfig | null): Promise<SpendConfig | null> {
  const name = await context.ui.dialog.prompt({
    title: "OpenCode Spend — name",
    description: "A name for this dashboard, for example “Karl’s Mac”.",
    placeholder: "My Mac",
    value: existing?.name ?? "",
  })
  if (name === undefined) return null
  if (!name.trim()) {
    await context.ui.dialog.alert({ title: "OpenCode Spend", message: "A name is required." })
    return null
  }

  const passphrase = await context.ui.dialog.prompt({
    title: "OpenCode Spend — passphrase",
    description:
      "Used by the iPhone app and other devices on your network. Stored only as a SHA-256 hash. Visible while typing.",
    placeholder: "at least 6 characters",
  })
  if (passphrase === undefined) return null
  if (passphrase.trim().length < 6) {
    await context.ui.dialog.alert({
      title: "OpenCode Spend",
      message: "Use a passphrase with at least 6 characters.",
    })
    return null
  }

  const repeat = await context.ui.dialog.prompt({
    title: "OpenCode Spend — repeat passphrase",
    placeholder: "same passphrase",
  })
  if (repeat === undefined) return null
  if (repeat !== passphrase) {
    await context.ui.dialog.alert({ title: "OpenCode Spend", message: "The passphrases do not match." })
    return null
  }

  const config: SpendConfig = {
    name: name.trim(),
    passphraseHash: sha256(passphrase),
    port: existing?.port ?? DEFAULT_PORT,
    serverPath: existing?.serverPath ?? DEFAULT_SERVER,
  }
  await saveConfig(config)
  return config
}

function SpendPage() {
  const context = usePlugin()
  const [state, setState] = createSignal<any>({ loading: true })

  const load = async () => {
    setState((current: any) => ({ ...current, loading: true, error: "" }))
    try {
      const config = await loadConfig()
      const port = config?.port ?? DEFAULT_PORT
      const root = baseURL(port)
      const [info, usage, local] = await Promise.all([
        fetch(`${root}/api/config`, { cache: "no-store", signal: AbortSignal.timeout(4000) }).then((r) => r.json()),
        fetch(`${root}/api/usage`, { cache: "no-store", signal: AbortSignal.timeout(8000) }).then((r) => r.json()),
        fetch(`${root}/api/local?days=30&provider=opencode`, {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        }).then((r) => r.json()),
      ])
      setState({ loading: false, error: "", info, usage, local, port, name: config?.name ?? info?.name })
    } catch (error) {
      setState({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  onMount(load)

  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "opencode.spend.refresh", title: "Refresh spend", bind: "r", run: load },
      {
        id: "opencode.spend.close",
        title: "Close spend",
        bind: "q",
        run: () => context.ui.router.navigate({ type: "home" }),
      },
      {
        id: "opencode.spend.browser",
        title: "Open spend in browser",
        bind: "o",
        run: () => openURL(baseURL(state().port ?? DEFAULT_PORT)),
      },
    ],
    bindings: ["opencode.spend.refresh", "opencode.spend.close", "opencode.spend.browser"],
  }))

  const line = (text: string, color = "#d8dce8") => <text fg={color}>{text}</text>

  return (
    <box flexDirection="column" padding={1}>
      {line(`OpenCode Spend · ${state().name ?? "Dashboard"}`, BLUE)}
      {line("─".repeat(64), DIM)}
      <Show when={state().loading}>
        {line("Loading…", MUTED)}
      </Show>
      <Show when={state().error}>
        {line(`Could not load: ${state().error}`, RED)}
        {line("Press r to retry.", MUTED)}
      </Show>
      <Show when={!state().loading && !state().error && state().usage?.usage}>
        {(() => {
          const usage = state().usage.usage
          const local = state().local?.range
          const daily = state().local
          return (
            <box flexDirection="column">
              {line("QUOTA", MUTED)}
              {line(
                `  Rolling  ${String(usage.rolling.percent).padStart(3)}%  ${percentBar(usage.rolling.percent)}`,
                usage.rolling.percent >= 85 ? RED : usage.rolling.percent >= 60 ? AMBER : GREEN,
              )}
              {line(
                `  Weekly   ${String(usage.weekly.percent).padStart(3)}%  ${percentBar(usage.weekly.percent)}`,
                usage.weekly.percent >= 85 ? RED : usage.weekly.percent >= 60 ? AMBER : VIOLET,
              )}
              {line(
                `  Monthly  ${String(usage.monthly.percent).padStart(3)}%  ${percentBar(usage.monthly.percent)}`,
                usage.monthly.percent >= 85 ? RED : usage.monthly.percent >= 60 ? AMBER : BLUE,
              )}
              {line("")}
              <Show when={local}>
                {line("SPEND · LAST 30 DAYS", MUTED)}
                {line(
                  `  ${money(local.cost)}${local.estimatedCost > 0 ? " ~estimated" : ""}   today ${money(
                    daily?.today?.cost ?? 0,
                  )}`,
                  GREEN,
                )}
                {line(
                  `  ${(local.messages ?? 0).toLocaleString()} responses · ${tokens(
                    (local.tokens?.input ?? 0) +
                      (local.tokens?.output ?? 0) +
                      (local.tokens?.reasoning ?? 0) +
                      (local.tokens?.cacheRead ?? 0),
                  )} tokens · ${daily?.models?.length ?? 0} models`,
                  MUTED,
                )}
                {line("")}
                {line("TOP SESSIONS", MUTED)}
                {(daily?.sessions ?? []).slice(0, 6).map((session: any) =>
                  line(
                    `  ${money(session.cost).padStart(9)}  ${clip(session.title || "Untitled session", 46)}`,
                    VIOLET,
                  ),
                )}
              </Show>
              <Show when={!local}>
                {line("Local history is off — add the server address in Settings.", AMBER)}
              </Show>
            </box>
          )
        })()}
      </Show>
      {line("")}
      {line("r refresh · o browser · q close", DIM)}
    </box>
  )
}

async function openFlow(context: any) {
  let config = await loadConfig()
  if (!config) {
    config = await runWizard(context)
    if (!config) return
  }

  try {
    await ensureServer(config)
    context.ui.router.navigate({ type: "plugin", name: "spend" })
    await context.ui.toast.show({
      title: `OpenCode Spend · ${config.name}`,
      message: "Dashboard opened inside OpenCode.",
      variant: "success",
    })
  } catch (error) {
    await context.ui.dialog.alert({
      title: "OpenCode Spend",
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

async function setupFlow(context: any) {
  const existing = await loadConfig()
  const config = await runWizard(context, existing)
  if (!config) return
  try {
    stopServer(config.port)
    await ensureServer(config)
    context.ui.router.navigate({ type: "plugin", name: "spend" })
    await context.ui.toast.show({
      title: `OpenCode Spend · ${config.name}`,
      message: "Saved. Use /spend to open the dashboard.",
      variant: "success",
    })
  } catch (error) {
    await context.ui.dialog.alert({
      title: "OpenCode Spend",
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

export default Plugin.define({
  id: "opencode.spend",
  async setup(context: any) {
    const unregister = context.ui.router.register({
      name: "spend",
      render: () => <SpendPage />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode.spend.open",
          title: "OpenCode Spend: Open dashboard",
          description: "Start the local server and open the spend dashboard in OpenCode",
          group: "OpenCode Spend",
          palette: true,
          slash: { name: "spend" },
          run: () => openFlow(context),
        },
        {
          id: "opencode.spend.setup",
          title: "OpenCode Spend: Change name or passphrase",
          group: "OpenCode Spend",
          palette: true,
          slash: { name: "spend-setup" },
          run: () => setupFlow(context),
        },
        {
          id: "opencode.spend.stop",
          title: "OpenCode Spend: Stop server",
          group: "OpenCode Spend",
          palette: true,
          run: async () => {
            const config = await loadConfig()
            stopServer(config?.port ?? DEFAULT_PORT)
            await context.ui.toast.show({ title: "OpenCode Spend", message: "Server stopped" })
          },
        },
        {
          id: "opencode.spend.status",
          title: "OpenCode Spend: Status",
          group: "OpenCode Spend",
          palette: true,
          run: async () => {
            const config = await loadConfig()
            if (!config) {
              await context.ui.dialog.alert({
                title: "OpenCode Spend",
                message: "Not set up yet. Run /spend to choose a name and passphrase.",
              })
              return
            }
            const info = await serverInfo(config.port)
            await context.ui.dialog.alert({
              title: `OpenCode Spend · ${config.name}`,
              message: [
                `Dashboard: ${baseURL(config.port)}`,
                `Server: ${info?.ok ? "running" : "stopped"}`,
                `Local key: ${info?.hasLocalKey ? "yes" : "no"}`,
                `Passphrase hash: ${config.passphraseHash.slice(0, 12)}…`,
              ].join("\n"),
            })
          },
        },
      ],
      bindings: [],
    }))

    try {
      const config = await loadConfig()
      if (config) await ensureServer(config)
    } catch {
      /* never break OpenCode startup because of the dashboard */
    }

    return unregister
  },
})
