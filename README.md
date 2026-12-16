# llamaswap-opencode-plugin

An [opencode](https://github.com/opencode-ai/opencode) plugin that auto-discovers LLM models from a [llama-swap](https://github.com/mostlygeek/llama-swap) proxy server and injects them into opencode's provider config at startup.

## Features

- **Auto-discovery** — fetches available models from llama-swap's `/v1/models` endpoint and registers them as opencode models (models, aliases, selectors and peers)
- **Context limits** — uses the `context_length` / `context_window` that llama-swap reports per model (set via `capabilities.context` in the llama-swap config, or auto-discovered from the loaded model), falling back to 32768
- **Capability mapping** — maps llama-swap capability flags (`vision`, `function_calling`, plus a manual `metadata.thinking` flag) to opencode capabilities (`attachment`, `tool_call`, `reasoning`)
- **Load status** — the model list tool shows which models are currently loaded (`status.value` from `/v1/models`, cross-checked against `/running`)
- **API key support** — sends `Authorization: Bearer <key>` when an API key is configured, for llama-swap instances with auth enabled
- **Graceful fallback** — network errors at startup are logged but don't block opencode

## Requirements

- [bun](https://bun.sh) runtime
- [opencode](https://github.com/opencode-ai/opencode) with plugin support
- A running [llama-swap](https://github.com/mostlygeek/llama-swap) instance

## Installation

1. Clone this repo:
   ```sh
   git clone https://github.com/CoryBR/llamaswap-opencode-plugin.git
   ```

2. Register the plugin in `~/.config/opencode/opencode.json`:
   ```json
   {
     "plugin": [
       "file:///path/to/llamaswap-opencode-plugin/llamaswap.ts"
     ]
   }
   ```

3. Restart opencode — models from llama-swap will appear in the model picker.

## Configuration

Settings are read from environment variables. As a convenience, a `.env` file
next to `llamaswap.ts` is loaded automatically (real environment variables take
precedence), so you can keep your URL and API key there.

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `LLAMASWAP_URL` (or `LLAMA_SWAP_URL`) | `http://localhost:8090` | Base URL of your llama-swap instance, with or without the `/v1` suffix |
| `LLAMASWAP_API_KEY` (or `LLAMA_SWAP_API_KEY`) | — | API key sent as `Authorization: Bearer <key>` (needed when the instance has auth enabled) |
| `LLAMASWAP_PROVIDER` | `llama.cpp` | opencode provider name to register models under |

## Tools

The plugin registers three tools available during opencode sessions:

| Tool | Description |
|------|-------------|
| `llamaswap_models` | List all models with load status (loaded/unloaded), context length and capabilities |
| `llamaswap_status` | Show currently running models with state (`starting`/`ready`/`stopping`) and TTL |
| `llamaswap_unload` | Unload the current model to free VRAM |

## Architecture

Single-file plugin (`llamaswap.ts`) with no runtime dependencies beyond bun's built-in `fetch`. Uses only `import type` from `@opencode-ai/plugin` since `file://` plugins don't get dependencies installed.

The `config` hook runs at startup, fetching the model list and mutating the shared config object in-place. Models already defined in your config are skipped (manual overrides always win). It also fills in the provider's connection (`npm`, `options.baseURL`, `options.apiKey`) from the environment when those fields are missing, so a fresh clone works without defining the provider by hand.

## License

MIT
