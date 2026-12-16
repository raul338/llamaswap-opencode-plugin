/**
 * llama-swap Plugin for OpenCode
 *
 * Auto-discovers models from a llama-swap instance and injects them into
 * the opencode provider config. Also provides tools for runtime model
 * management (list, status, unload).
 *
 * Built against llama-swap's current API: /v1/models entries carry a
 * top-level context_length / context_window (set through the model's
 * `capabilities.context` or auto-discovered from the loaded model) and a
 * `status.value` field ("loaded" / "unloaded", omitted for peer models).
 */

import type { Plugin } from "@opencode-ai/plugin"
import { readFileSync } from "node:fs"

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

async function fetchJSON<T>(path: string): Promise<T> {
  const resp = await fetch(`${validServerURL()}${path}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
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

function mapCapabilities(model: LlamaSwapModel): Record<string, boolean> {
  const mapped: Record<string, boolean> = {}
  const caps = model.capabilities || {}
  const inputs = model.architecture?.input_modalities || []
  if (caps.vision === true || inputs.includes("image")) mapped.attachment = true
  if (caps.function_calling === true) mapped.tool_call = true
  // Reasoning is not auto-discovered: honor a manual metadata.thinking flag.
  if (model.meta?.llamaswap?.thinking === true) mapped.reasoning = true
  return mapped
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

export const LlamaSwapPlugin: Plugin = async () => {
  loadDotEnv()

  return {
    config: async (config) => {
      const provider = providerName()
      try {
        const data = await fetchJSON<{ data: LlamaSwapModel[] }>("/v1/models")

        // Ensure provider section exists
        if (!config.provider) config.provider = {}
        if (!config.provider[provider]) config.provider[provider] = {}
        if (!config.provider[provider].models)
          config.provider[provider].models = {}

        const prov = config.provider[provider]

        // Models under a provider without an endpoint fail with
        // `"undefined/chat/completions" cannot be parsed as a URL`, so fill in
        // the connection from the environment. Anything defined by hand wins.
        if (!prov.npm) prov.npm = "@ai-sdk/openai-compatible"
        if (!prov.options) prov.options = {}
        if (!prov.options.baseURL) prov.options.baseURL = `${serverURL()}/v1`
        const apiKey = envFirst("LLAMASWAP_API_KEY", "LLAMA_SWAP_API_KEY")
        if (apiKey && !prov.options.apiKey) prov.options.apiKey = apiKey

        const existingModels = prov.models!

        let injected = 0
        for (const model of data.data) {
          // Skip models already manually defined (manual overrides win)
          if (existingModels[model.id]) continue

          const modelConfig: Record<string, unknown> = {
            name: model.name || model.id,
            limit: {
              context: parseContextLimit(model),
              output: DEFAULT_OUTPUT_LIMIT,
            },
          }

          Object.assign(modelConfig, mapCapabilities(model))

          existingModels[model.id] = modelConfig as any
          injected++
        }

        console.log(
          `[llamaswap] injected ${injected}/${data.data.length} models into provider "${provider}" from ${serverURL()}`,
        )
      } catch (err) {
        console.error(
          `[llamaswap] Failed to fetch models from ${serverURL()}: ${err}`,
        )
      }
    },

    tool: {
      llamaswap_models: {
        description:
          "List all models on the llama-swap server with load status, context length and capabilities",
        args: {},
        async execute() {
          const data = await fetchJSON<{ data: LlamaSwapModel[] }>(
            "/v1/models",
          )
          const loaded = data.data.filter(
            (m) => m.status?.value === "loaded",
          ).length
          const lines = data.data.map(describeModel)
          return `${data.data.length} models (${loaded} loaded):\n\n${lines.join("\n")}`
        },
      },

      llamaswap_status: {
        description:
          "Show currently running/loaded models on the llama-swap server",
        args: {},
        async execute() {
          const data = await fetchJSON<{ running: LlamaSwapRunningModel[] }>(
            "/running",
          )
          const list = data.running || []
          if (list.length === 0) return "No models currently loaded."

          const lines = list.map((r) => {
            const parts = [r.model]
            if (r.state) parts.push(`state=${r.state}`)
            parts.push(r.ttl ? `ttl=${r.ttl}s` : "ttl=none (stays loaded)")
            if (r.proxy) parts.push(`proxy=${r.proxy}`)
            if (r.name) parts.push(`"${r.name}"`)
            return `- ${parts.join(" | ")}`
          })
          return `${list.length} model(s) running:\n\n${lines.join("\n")}`
        },
      },

      llamaswap_unload: {
        description:
          "Unload the current model from the llama-swap server to free VRAM",
        args: {},
        async execute() {
          const resp = await fetch(`${validServerURL()}/unload`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(FETCH_TIMEOUT),
          })
          if (resp.ok) {
            return "Model unloaded successfully."
          }
          return `Unload failed: HTTP ${resp.status} ${resp.statusText}`
        },
      },
    },
  }
}
