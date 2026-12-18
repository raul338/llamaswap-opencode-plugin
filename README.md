# llamaswap-opencode-plugin

An [opencode](https://opencode.ai) plugin (V2) that auto-discovers LLM models from a [llama-swap](https://github.com/mostlygeek/llama-swap) proxy server and registers them as an opencode provider at startup.

## Features

- **Auto-discovery** — fetches available models from llama-swap's `/v1/models` endpoint and registers them (models, aliases, selectors and peers) under a provider built from your environment
- **Provider bootstrap** — if you don't define the provider by hand, the plugin creates it: `@opencode/ai/providers/openai-compatible` with `baseURL` and `Authorization` header from your env
- **Context limits** — uses the `context_length` / `context_window` that llama-swap reports per model (set via `capabilities.context` in the llama-swap config, or auto-discovered from the loaded model), falling back to 32768
- **Capability mapping** — maps llama-swap capability flags (`vision`, `function_calling`) to V2 model capabilities (`tools`, `input`/`output` modalities)
- **Load status** — the model list tool shows which models are currently loaded (`status.value` from `/v1/models`, cross-checked against `/running`)
- **API key support** — sends `Authorization: Bearer <key>` when an API key is configured, for llama-swap instances with auth enabled
- **Graceful fallback** — network errors at startup are logged (with `LLAMASWAP_DEBUG` on) but don't block opencode
- **Actionable config errors** — a deterministic misconfiguration (e.g. `LLAMASWAP_URL` without a scheme) fails the plugin load with a clear message in the plugin status and server log, because V2 swallows plugin `console` output

## Requirements

- [opencode V2](https://opencode.ai/docs/build/plugins) — **V1 is not supported**: V2 does not run V1 plugin code and refuses single-file plugin paths
- A running [llama-swap](https://github.com/mostlygeek/llama-swap) instance

## Installation

1. Clone this repo:
   ```sh
   git clone https://github.com/CoryBR/llamaswap-opencode-plugin.git
   ```

2. Register the plugin directory in `~/.config/opencode/opencode.json` (global) or in a project's `opencode.json(c)`:
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       "file:///absolute/path/to/llamaswap-opencode-plugin"
     ]
   }
   ```
   Alternatively, copy or symlink the directory into `.opencode/plugins/llamaswap/` for automatic per-project loading. The path must name a **directory** — V2 skips single `.ts` files with a "configured plugin path must be a directory" warning.

3. Set the configuration below (a `.env` file next to `index.ts` works too).

4. Open opencode — the llama-swap models appear in the model picker. Config changes apply live; no restart needed.

## Configuration

Settings are read from environment variables. As a convenience, a `.env` file
next to `index.ts` is loaded automatically (real environment variables take
precedence), so you can keep your URL and API key there.

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `LLAMASWAP_URL` (or `LLAMA_SWAP_URL`) | `http://localhost:8090` | Base URL of your llama-swap instance, with or without the `/v1` suffix |
| `LLAMASWAP_API_KEY` (or `LLAMA_SWAP_API_KEY`) | — | API key sent as `Authorization: Bearer <key>` (needed when the instance has auth enabled) |
| `LLAMASWAP_PROVIDER` | `llama.cpp` | opencode provider name to register models under |
| `LLAMASWAP_DEBUG` (or `LLAMA_SWAP_DEBUG`) | off | Set to `1`/`true`/`yes`/`on` to write setup diagnostics (resolved config, provider branch, effective `baseURL`, registered models) to `<data>/opencode/log/llamaswap.log`, next to `opencode.log`; off by default, then nothing is written |

If you define the provider yourself in `opencode.json(c)`, your definition always wins: the plugin only adds the models you didn't define and never touches your provider settings.

## Tools

The plugin registers three tools available during opencode sessions:

| Tool | Description |
|------|-------------|
| `llamaswap_models` | List all models with load status (loaded/unloaded), context length and capabilities |
| `llamaswap_status` | Show currently running models with state (`starting`/`ready`/`stopping`) and TTL |
| `llamaswap_unload` | Unload the current model to free VRAM |

## Architecture

This directory is itself the plugin: a local plugin directory without
`package.json`, whose root `index.ts` is the server part (OpenCode injects the
`@opencode/plugin` SDK, so the runtime import works without installed
dependencies).

`setup` registers the three tools through `ctx.tool.transform`, fetches the
model list, and registers the provider and models through
`ctx.provider.transform`. Models already defined in your config are skipped
(manual overrides always win); everything else — provider package, `baseURL`,
auth header — is filled from the environment only when missing. Without an
endpoint every model would fail with `"undefined/chat/completions" cannot be
parsed as a URL`, which is why the bootstrap exists.

Note: V2's model schema has no `reasoning` capability, so a manual
`metadata.thinking` flag in llama-swap is not mapped anywhere.

## License

MIT
