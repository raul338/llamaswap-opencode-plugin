/**
 * llama-swap Plugin for OpenCode (V2)
 *
 * Auto-discovers models from a llama-swap instance and registers them as an
 * opencode provider at startup. Also provides tools for runtime model
 * management (list, status, unload).
 *
 * Built against llama-swap's current API: /v1/models entries carry a
 * top-level context_length / context_window (set through the model's
 * `capabilities.context` or auto-discovered from the loaded model) and a
 * `status.value` field ("loaded" / "unloaded", omitted for peer models).
 *
 * V2 plugin shape: this directory IS the plugin (a local plugin directory
 * without package.json; its root `index.ts` is the server part). OpenCode
 * injects the `@opencode/plugin` SDK, so the runtime import below is safe.
 */

import { Plugin, Provider, Model } from "@opencode/plugin"
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const FETCH_TIMEOUT = 5000
const DEFAULT_OUTPUT_LIMIT = 65536
const DEFAULT_CONTEXT_LIMIT = 32768

interface LlamaSwapMeta {
  /** Entry kind: model, alias, selector or peer */
  type?: string
  /** Real model id an alias entry points at */
  modelID?: string
  aliases?: string[]
  upstream?: string
  /** Anything from the model's `metadata:` block in the llama-swap config */
  [key: string]: unknown
}

interface LlamaSwapModel {
  id: string
  name?: string
  description?: string
  architecture?: {
    input_modalities?: string[]
    output_modalities?: string[]
    modality?: string
  }
  capabilities?: Record<string, boolean>
  context_length?: number
  context_window?: number
  meta?: {
    llamaswap?: LlamaSwapMeta
    n_ctx?: number
  }
  /** Present for local models/aliases/selectors, omitted for peers */
  status?: { value?: string }
}

interface LlamaSwapRunningModel {
  model: string
  state?: string
  cmd?: string
  proxy?: string
  ttl?: number
  name?: string
  description?: string
}

// --- configuration ---------------------------------------------------------

// Bun auto-loads .env from the process cwd, but opencode may be launched
// from another directory, so also read a .env sitting next to this plugin.
// Real environment variables always win over file values.
function loadDotEnv(): void {
  let text: string
  try {
    text = readFileSync(`${import.meta.dir}/.env`, "utf8")
  } catch {
    return
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    if (!key || process.env[key] !== undefined) continue
    let value = trimmed.slice(eq + 1).trim()
    const quote = value[0]
    if (
      (quote === '"' || quote === "'") &&
      value.length > 1 &&
      value.endsWith(quote)
    ) {
      value = value.slice(1, -1)
    }
    process.env[key] = value
  }
}

function envFirst(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]
    if (value !== undefined && value !== "") return value
  }
  return undefined
}

// Accepts a base URL with or without the /v1 suffix: management endpoints
// (/running, /unload) live at the server root, the model list at /v1/models.
function serverURL(): string {
  const url =
    envFirst("LLAMASWAP_URL", "LLAMA_SWAP_URL") || "http://localhost:8090"
  return url.replace(/\/+$/, "").replace(/\/v1$/, "")
}

// Same as serverURL() but rejects values that are not parseable URLs (e.g. a
// host without a scheme) with an actionable message instead of a raw
// ERR_INVALID_URL coming out of fetch.
function validServerURL(): string {
  const url = serverURL()
  try {
    new URL(url)
  } catch {
    throw new Error(
      `LLAMASWAP_URL is not a valid URL: "${url}" (include the http:// or https:// scheme)`,
    )
  }
  return url
}

function providerName(): string {
  return envFirst("LLAMASWAP_PROVIDER") || "llama.cpp"
}

function authHeaders(): Record<string, string> {
  const key = envFirst("LLAMASWAP_API_KEY", "LLAMA_SWAP_API_KEY")
  return key ? { Authorization: `Bearer ${key}` } : {}
}

// --- diagnostics log ---------------------------------------------------------

// Diagnostics are opt-in: LLAMASWAP_DEBUG (or LLAMA_SWAP_DEBUG) must be set to
// a truthy value (1, true, yes, on) — in the environment or the .env — or
// nothing is written to console or to llamaswap.log. opencode swallows plugin
// console output: console.log/error reach neither the terminal nor
// opencode.log (verified on v2.6.4, even with --log-level debug), so when
// enabled every diagnostic line is also appended to a file of its own, right
// next to opencode.log: <data dir>/opencode/log/llamaswap.log
// (~/.local/share/opencode/log/llamaswap.log, or $XDG_DATA_HOME/opencode/log/).
function logEnabled(): boolean {
  const value = envFirst("LLAMASWAP_DEBUG", "LLAMA_SWAP_DEBUG")
  if (value === undefined) return false
  return !["0", "false", "no", "off"].includes(value.toLowerCase())
}

function logDir(): string {
  const dataDir =
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(dataDir, "opencode", "log")
}

function logFile(): string {
  return join(logDir(), "llamaswap.log")
}

// Truncated on every plugin setup, so the file always describes the latest run.
function startLog(): void {
  if (!logEnabled()) return
  try {
    mkdirSync(logDir(), { recursive: true })
    writeFileSync(logFile(), "")
  } catch {
    // diagnostics must never break the plugin
  }
}

function logLine(message: string): void {
  if (!logEnabled()) return
  const line = `${new Date().toISOString()} [llamaswap] ${message}\n`
  console.log(line.trimEnd())
  try {
    mkdirSync(logDir(), { recursive: true })
    appendFileSync(logFile(), line)
  } catch {
    // diagnostics must never break the plugin
  }
}

// The plugin editor does NOT see providers defined in the user's config file:
// editor.get() returns undefined for them, the plugin bootstraps its own
// provider, and the config's options end up overriding it anyway (verified on
// v2.6.4: a config baseURL without /v1 makes message sends 404 while
// /v1/models still loads). So check the config files directly to log which
// endpoint messages will really use.
function configCandidates(): string[] {
  const paths: string[] = []
  if (process.env.OPENCODE_CONFIG) paths.push(process.env.OPENCODE_CONFIG)
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  paths.push(join(configDir, "opencode", "opencode.json"))
  paths.push(join(configDir, "opencode", "opencode.jsonc"))
  paths.push(join(process.cwd(), "opencode.json"))
  paths.push(join(process.cwd(), "opencode.jsonc"))
  return paths
}

function findManualProvider(
  provider: string,
): { path: string; baseURL?: string } | undefined {
  for (const path of configCandidates()) {
    let cfg: any
    try {
      cfg = JSON.parse(readFileSync(path, "utf8"))
    } catch {
      continue // missing file or jsonc with comments: best effort only
    }
    const entry = cfg?.provider?.[provider]
    if (entry === undefined) continue
    return {
      path,
      baseURL: entry?.options?.baseURL ?? entry?.settings?.baseURL,
    }
  }
  return undefined
}

async function fetchJSON<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  const resp = await fetch(`${validServerURL()}${path}`, {
    headers: authHeaders(),
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT),
  })
  if (!resp.ok) {
    const body = (await resp.text().catch(() => "")).slice(0, 200)
    throw new Error(
      `HTTP ${resp.status} ${resp.statusText} on ${path}${body ? `: ${body}` : ""}`,
    )
  }
  return (await resp.json()) as T
}

// --- model mapping ---------------------------------------------------------

// Configured context (capabilities.context) or auto-discovered n_ctx:
// llama-swap reports the same value under both top-level keys.
function reportedContext(model: LlamaSwapModel): number | undefined {
  for (const value of [
    model.context_length,
    model.context_window,
    model.meta?.n_ctx,
  ]) {
    if (typeof value === "number" && value > 0) return value
  }
  return undefined
}

function parseContextLimit(model: LlamaSwapModel): number {
  return reportedContext(model) ?? DEFAULT_CONTEXT_LIMIT
}

function trueCapabilities(model: LlamaSwapModel): string[] {
  return Object.entries(model.capabilities || {})
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
}

// V2 model capabilities: `tools` for function calling, `input`/`output`
// modality lists (vision is an "image" input modality). There is no reasoning
// capability in the V2 schema, so a manual `metadata.thinking` flag is not
// mapped anywhere.
function toCapabilities(model: LlamaSwapModel): {
  tools: boolean
  input: string[]
  output: string[]
} {
  const caps = model.capabilities || {}
  const inputs = model.architecture?.input_modalities || []
  const vision = caps.vision === true || inputs.includes("image")
  return {
    tools: caps.function_calling === true,
    input: vision ? ["text", "image"] : ["text"],
    output: ["text"],
  }
}

function toModelInfo(
  providerID: Provider.ID,
  model: LlamaSwapModel,
): Model.Info {
  return {
    ...Model.Info.default(providerID, Model.ID.make(model.id)),
    name: model.name || model.id,
    limit: {
      context: parseContextLimit(model),
      output: DEFAULT_OUTPUT_LIMIT,
    },
    capabilities: toCapabilities(model),
  }
}

function describeModel(model: LlamaSwapModel): string {
  const meta = model.meta?.llamaswap || {}
  const parts = [model.id]

  const status = model.status?.value
  if (status === "loaded" || status === "unloaded") parts.push(`[${status}]`)
  else parts.push("[peer]")

  const ctx = reportedContext(model)
  if (ctx) parts.push(`ctx=${ctx}`)

  const caps = trueCapabilities(model)
  if (caps.length) parts.push(`caps=${caps.join(",")}`)

  if (meta.type === "alias" && meta.modelID) parts.push(`alias of ${meta.modelID}`)
  else if (meta.type === "selector") parts.push("selector")
  else if (meta.type === "peer") parts.push("peer model")

  if (model.name && model.name !== model.id) parts.push(`"${model.name}"`)

  return parts.join(" | ")
}

// --- plugin ----------------------------------------------------------------

export default Plugin.define({
  id: "llamaswap",
  async setup(ctx) {
    loadDotEnv()
    startLog()

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "llamaswap_models",
        description:
          "List all models on the llama-swap server with load status, context length and capabilities",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const data = await fetchJSON<{ data: LlamaSwapModel[] }>(
            "/v1/models",
            context.signal,
          )
          const loaded = data.data.filter(
            (m) => m.status?.value === "loaded",
          ).length
          const lines = data.data.map(describeModel)
          return {
            content: `${data.data.length} models (${loaded} loaded):\n\n${lines.join("\n")}`,
          }
        },
      })

      editor.add({
        name: "llamaswap_status",
        description:
          "Show currently running/loaded models on the llama-swap server",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const data = await fetchJSON<{ running: LlamaSwapRunningModel[] }>(
            "/running",
            context.signal,
          )
          const list = data.running || []
          if (list.length === 0)
            return { content: "No models currently loaded." }

          const lines = list.map((r) => {
            const parts = [r.model]
            if (r.state) parts.push(`state=${r.state}`)
            parts.push(r.ttl ? `ttl=${r.ttl}s` : "ttl=none (stays loaded)")
            if (r.proxy) parts.push(`proxy=${r.proxy}`)
            if (r.name) parts.push(`"${r.name}"`)
            return `- ${parts.join(" | ")}`
          })
          return {
            content: `${list.length} model(s) running:\n\n${lines.join("\n")}`,
          }
        },
      })

      editor.add({
        name: "llamaswap_unload",
        description:
          "Unload the current model from the llama-swap server to free VRAM",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_input, context) {
          const resp = await fetch(`${validServerURL()}/unload`, {
            headers: authHeaders(),
            signal: context.signal ?? AbortSignal.timeout(FETCH_TIMEOUT),
          })
          if (resp.ok) return { content: "Model unloaded successfully." }
          return {
            content: `Unload failed: HTTP ${resp.status} ${resp.statusText}`,
          }
        },
      })
    })

    // A deterministic config error (unparseable URL) throws on purpose: V2
    // swallows plugin console output, while a failed setup surfaces the
    // reason in the plugin status (TUI, `opencode api get /api/plugin`) and
    // in the server log. Transient network errors stay graceful below.
    validServerURL()

    logLine(
      `config: url=${serverURL()} provider="${providerName()}" apiKey=${envFirst("LLAMASWAP_API_KEY", "LLAMA_SWAP_API_KEY") ? "set" : "none"}`,
    )

    if (logEnabled()) {
      const manual = findManualProvider(providerName())
      if (manual) {
        logLine(
          `WARNING: config file ${manual.path} defines provider "${providerName()}"${manual.baseURL ? ` with baseURL=${manual.baseURL}` : " without a baseURL"} — its endpoint overrides the plugin's, messages are sent there`,
        )
      }
    }

    let data: { data: LlamaSwapModel[] }
    try {
      data = await fetchJSON<{ data: LlamaSwapModel[] }>("/v1/models")
    } catch (err) {
      logLine(`Failed to fetch models from ${serverURL()}: ${err}`)
      return
    }

    logLine(
      `fetched ${data.data.length} models from ${serverURL()}/v1/models`,
    )

    await ctx.provider.transform((editor) => {
      const providerID = Provider.ID.make(providerName())
      const existing = editor.get(providerID)
      const infos = data.data.map((model) => toModelInfo(providerID, model))

      if (!existing) {
        // Bootstrap the connection from the environment: a provider with
        // models but no endpoint fails every request with
        // `"undefined/chat/completions" cannot be parsed as a URL`.
        const key = envFirst("LLAMASWAP_API_KEY", "LLAMA_SWAP_API_KEY")
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: providerName(),
            activation: "enabled",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `${serverURL()}/v1` },
            ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}),
          },
          models: infos,
        })
        logLine(
          `provider "${providerName()}" not found in the plugin editor; created it with baseURL=${serverURL()}/v1 (chat completions: ${serverURL()}/v1/chat/completions)`,
        )
      } else {
        // Manual provider definitions win: keep its settings untouched and
        // only add the models it does not define yet.
        const have = new Set(existing.models.keys())
        const missing = infos.filter((info) => !have.has(info.id))
        if (missing.length > 0) {
          editor.models.set(providerID, [
            ...existing.models.values(),
            ...missing,
          ])
        }
        // Chat requests use the manual definition's endpoint, not
        // LLAMASWAP_URL — log which one it is. A wrong or missing baseURL
        // here is the classic cause of a 404 when sending a message while
        // /v1/models still loads fine. The record shape is not fully typed
        // by the SDK, so probe both known field names.
        const record = existing as unknown as Record<string, any>
        const info = record.info ?? record.provider
        const baseURL =
          info?.settings?.baseURL ?? info?.options?.baseURL
        logLine(
          `provider "${providerName()}" already exists in the config; keeping its settings. Messages go to its endpoint (baseURL=${baseURL ?? "not found in provider record"}), not to ${serverURL()}/v1 — a wrong or missing baseURL here is the classic cause of a 404 when sending a message while /v1/models still loads`,
        )
      }

      logLine(
        `registered ${infos.length} models under provider "${providerName()}" from ${serverURL()}: ${infos.map((info) => info.id).join(", ")}`,
      )
    })
  },
})
