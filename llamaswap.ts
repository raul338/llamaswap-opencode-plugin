/**
 * llama-swap Plugin for OpenCode
 *
 * Auto-discovers models from a llama-swap instance and injects them into
 * the opencode provider config. Also provides tools for runtime model
 * management (list, status, unload).
 */

import type { Plugin } from "@opencode-ai/plugin"

const LLAMASWAP_URL = process.env.LLAMASWAP_URL || "http://localhost:8090"
const LLAMASWAP_PROVIDER = process.env.LLAMASWAP_PROVIDER || "llama.cpp"
const FETCH_TIMEOUT = 5000
const DEFAULT_OUTPUT_LIMIT = 65536
const DEFAULT_CONTEXT_LIMIT = 32768

interface LlamaSwapMeta {
  context?: string
  effective_context_per_slot?: string
  training_context?: string
  implementation?: string
  size?: string
  quantization?: string
  multimodal?: boolean
  thinking?: boolean
  tool_calling?: boolean
  [key: string]: unknown
}

interface LlamaSwapModel {
  id: string
  name?: string
  description?: string
  meta?: { llamaswap?: LlamaSwapMeta }
}

function parseContextLimit(meta: LlamaSwapMeta): number {
  // 1. Exact per-slot limit
  if (meta.effective_context_per_slot) {
    const val = parseInt(meta.effective_context_per_slot, 10)
    if (!isNaN(val) && val > 0) return val
  }

  // 2. training_context numeric field (usually matches the -c flag)
  if (meta.training_context) {
    const val = parseInt(meta.training_context, 10)
    if (!isNaN(val) && val > 0) return val
  }

  const ctxStr = meta.context || ""

  // 3. Parse "configured" value: "32K configured / 128K trained" → 32768
  const configuredMatch = ctxStr.match(/(\d+)[Kk]\s*configured/)
  if (configuredMatch) {
    return parseInt(configuredMatch[1], 10) * 1024
  }

  // 4. Any "K" value from context string as last resort
  const anyK = ctxStr.match(/(\d+)[Kk]/)
  if (anyK) {
    return parseInt(anyK[1], 10) * 1024
  }

  return DEFAULT_CONTEXT_LIMIT
}

async function fetchJSON<T>(path: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(`${LLAMASWAP_URL}${path}`, {
    ...options,
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  })
  return resp.json() as Promise<T>
}

export const LlamaSwapPlugin: Plugin = async () => {
  return {
    config: async (config) => {
      try {
        const data = await fetchJSON<{ data: LlamaSwapModel[] }>("/v1/models")

        // Ensure provider section exists
        if (!config.provider) config.provider = {}
        if (!config.provider[LLAMASWAP_PROVIDER])
          config.provider[LLAMASWAP_PROVIDER] = {}
        if (!config.provider[LLAMASWAP_PROVIDER].models)
          config.provider[LLAMASWAP_PROVIDER].models = {}

        const existingModels = config.provider[LLAMASWAP_PROVIDER].models!

        for (const model of data.data) {
          // Skip models already manually defined (manual overrides take precedence)
          if (existingModels[model.id]) continue

          const meta = model.meta?.llamaswap || ({} as LlamaSwapMeta)
          const contextLimit = parseContextLimit(meta)

          const modelConfig: Record<string, unknown> = {
            name: model.name || model.id,
            limit: {
              context: contextLimit,
              output: DEFAULT_OUTPUT_LIMIT,
            },
          }

          // Map capability flags
          if (meta.multimodal) modelConfig.attachment = true
          if (meta.thinking) modelConfig.reasoning = true
          if (meta.tool_calling) modelConfig.tool_call = true

          existingModels[model.id] = modelConfig as any
        }
      } catch (err) {
        console.error(
          `[llamaswap] Failed to fetch models from ${LLAMASWAP_URL}: ${err}`,
        )
      }
    },

    tool: {
      llamaswap_models: {
        description:
          "List all available models on the llama-swap server with metadata (size, quantization, context, backend)",
        args: {},
        async execute() {
          const data = await fetchJSON<{ data: LlamaSwapModel[] }>(
            "/v1/models",
          )
          const lines: string[] = []
          for (const m of data.data) {
            const meta = m.meta?.llamaswap || ({} as LlamaSwapMeta)
            const parts = [m.id]
            if (m.name && m.name !== m.id) parts.push(`"${m.name}"`)
            if (meta.size) parts.push(`size=${meta.size}`)
            if (meta.quantization) parts.push(`quant=${meta.quantization}`)
            if (meta.context) parts.push(`ctx=${meta.context}`)
            if (meta.implementation) parts.push(`backend=${meta.implementation}`)
            const caps: string[] = []
            if (meta.multimodal) caps.push("multimodal")
            if (meta.thinking) caps.push("thinking")
            if (meta.tool_calling) caps.push("tool_calling")
            if (caps.length) parts.push(`caps=[${caps.join(",")}]`)
            lines.push(parts.join(" | "))
          }
          return `${data.data.length} models available:\n\n${lines.join("\n")}`
        },
      },

      llamaswap_status: {
        description:
          "Show currently running/loaded models on the llama-swap server",
        args: {},
        async execute() {
          const data = await fetchJSON<{ running: unknown[] }>("/running")
          if (!data.running || data.running.length === 0) {
            return "No models currently loaded."
          }
          return `Running models:\n${JSON.stringify(data.running, null, 2)}`
        },
      },

      llamaswap_unload: {
        description:
          "Unload the current model from the llama-swap server to free VRAM",
        args: {},
        async execute() {
          const resp = await fetch(`${LLAMASWAP_URL}/unload`, {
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
