# llamaswap-opencode-plugin

An [opencode](https://github.com/opencode-ai/opencode) plugin that auto-discovers LLM models from a [llama-swap](https://github.com/mostlygeek/llama-swap) proxy server and injects them into opencode's provider config at startup.

## Features

- **Auto-discovery** — fetches available models from llama-swap's `/v1/models` endpoint and registers them as opencode models
- **Context limit parsing** — extracts context window sizes from llama-swap metadata (per-slot limits, training context, configured values)
- **Capability mapping** — maps llama-swap flags (`multimodal`, `thinking`, `tool_calling`) to opencode capabilities (`attachment`, `reasoning`, `tool_call`)
- **Runtime tools** — list models, check loaded status, and unload models to free VRAM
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

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `LLAMASWAP_URL` | `http://localhost:8090` | Base URL of your llama-swap instance |
| `LLAMASWAP_PROVIDER` | `llama.cpp` | opencode provider name to register models under |

## Tools

The plugin registers three tools available during opencode sessions:

| Tool | Description |
|------|-------------|
| `llamaswap_models` | List all available models with metadata (size, quantization, context, backend, capabilities) |
| `llamaswap_status` | Show currently loaded/running models |
| `llamaswap_unload` | Unload the current model to free VRAM |

## Architecture

Single-file plugin (`llamaswap.ts`) with no runtime dependencies beyond bun's built-in `fetch`. Uses only `import type` from `@opencode-ai/plugin` since `file://` plugins don't get dependencies installed.

The `config` hook runs at startup, fetching the model list and mutating the shared config object in-place. Models already defined in your config are skipped (manual overrides always win).

## License

MIT
