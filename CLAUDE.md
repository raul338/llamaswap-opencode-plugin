# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A single-file opencode plugin (V2) — the repo directory IS the plugin: root `index.ts` is the server part of a local plugin directory without `package.json`. It auto-discovers LLM models from a llama-swap proxy server and registers them as an opencode provider at startup. Also exposes tools for runtime model management.

Registered in `opencode.json(c)` under `plugins` as a **directory** path (`file:///abs/path/to/repo` or copied into `.opencode/plugins/llamaswap/`). V2 refuses single-file plugin paths ("configured plugin path must be a directory"), and V1 plugin code does not run in V2 — **V1 is not supported anymore** (the old `llamaswap.ts` entry is gone).

Settings come from env vars (`LLAMASWAP_URL` or `LLAMA_SWAP_URL`, `LLAMASWAP_API_KEY` or `LLAMA_SWAP_API_KEY`, `LLAMASWAP_PROVIDER`, `LLAMASWAP_DEBUG` or `LLAMA_SWAP_DEBUG`); a `.env` file next to `index.ts` is loaded as a fallback (gitignored, holds the test instance URL + API key). The URL may include or omit the `/v1` suffix. The target provider defaults to `"llama.cpp"` (configurable via `LLAMASWAP_PROVIDER` env var).

## Testing

No test framework. Smoke-test with an ISOLATED opencode instance — never point tests at the user's global config, and never select unloaded models (that would load them on the shared instance). `--standalone` is required: without it the CLI attaches to the shared background service (which has its own env and a cached module registry, so code changes don't take effect and plugin state leaks between runs):

```sh
env -u OPENCODE_CONFIG -u OPENCODE_PASSWORD -u OPENCODE_SERVER_PASSWORD -u OPENCODE_CLIENT -u OPENCODE_BINARY \
  XDG_CONFIG_HOME=/tmp/opencode/plugin-test/xdg XDG_DATA_HOME=/tmp/opencode/plugin-test/data \
  XDG_STATE_HOME=/tmp/opencode/plugin-test/state XDG_RUNTIME_DIR=/tmp/opencode/plugin-test/runtime \
  OPENCODE_CONFIG=/tmp/opencode/plugin-test/opencode.json \
  timeout 120 ~/.opencode/bin/opencode run --standalone --model "llama-swap/Qwen 4 35B-A3B" "responde: ok"
```

The test config registers `"plugins": ["file:///home/raul/repos/personal/llamaswap-opencode-plugin"]`. Model IDs on the test instance change when its config changes (currently `Qwen 4 35B-A3B`, loaded, so runs are safe — check with the `llamaswap_models` tool if a model comes back unavailable). `opencode` on PATH may be the V1 CLI (no `--standalone`, cannot run V2 plugins) — use the V2 binary at `~/.opencode/bin/opencode`.

The plugin writes its diagnostics to `<data>/opencode/log/llamaswap.log` (next to `opencode.log`) only when `LLAMASWAP_DEBUG` (or `LLAMA_SWAP_DEBUG`) is set to a truthy value (`1`, `true`, `yes`, `on`) — off by default, then nothing is written anywhere. opencode swallows plugin `console.*` entirely — it reaches neither the terminal nor `opencode.log`, not even with `--print-logs --log-level debug` (verified on v2.6.4) — so the plugin appends each diagnostic line to that file itself (truncated at every setup, `XDG_DATA_HOME`-aware).

## Key Constants

- `FETCH_TIMEOUT = 5000` (ms) — network timeout for all llama-swap requests
- `DEFAULT_OUTPUT_LIMIT = 65536` — output token limit set on auto-discovered models
- `DEFAULT_CONTEXT_LIMIT = 32768` — fallback when the model reports no context

## Architecture

- **`setup` (V2)**: loads `.env`, registers the three tools via `ctx.tool.transform` (JSON-schema `input`, executors return `{ content }` and honor `context.signal`), fetches `/v1/models` (graceful on errors), then registers the provider via `ctx.provider.transform`:
  - provider missing → `editor.add` with `Provider.Info.empty` + `activation: "enabled"` + `package: "@opencode/ai/providers/openai-compatible"` + `settings.baseURL` = URL + `/v1` + `headers.Authorization` Bearer when a key is set (a provider with models but no endpoint fails every request with `"undefined/chat/completions" cannot be parsed as a URL`).
  - an unparseable `LLAMASWAP_URL` throws during setup so the reason surfaces in the plugin status (`opencode api get /api/plugin`, TUI) and the server log — V2 swallows plugin `console.*`, so console logging is best-effort only and the real diagnostics go to `llamaswap.log` (see below).
  - provider present (manual) → settings untouched; only missing models appended via `editor.models.set` with the captured existing inventory. Caveat (verified on v2.6.4): `editor.get()` did NOT see config-defined providers (returned undefined), and the config's `options` override the bootstrapped provider's settings anyway — a manual `baseURL` without `/v1` makes every message send 404 (`/chat/completions` instead of `/v1/chat/completions`) while `/v1/models` still loads. That is why setup also reads the config files (`OPENCODE_CONFIG`, `$XDG_CONFIG_HOME/opencode/opencode.json(c)`, cwd) and logs a WARNING with the provider's configured `baseURL`.
  - Context limit priority: top-level `context_length` > `context_window` > `meta.n_ctx` > 32768 — llama-swap fills those from the model's `capabilities.context` config or auto-discovers them from the loaded model. Capability mapping: `capabilities.function_calling` → `capabilities.tools`, `capabilities.vision` (or `architecture.input_modalities` containing `image`) → `"image"` in `capabilities.input`; the V2 schema has no reasoning capability, so manual `meta.llamaswap.thinking` is not mapped. All entries are injected (models, aliases, selectors, peers); models already in config are skipped (manual overrides win).
- **Diagnostics log** (`llamaswap.log`, opt-in via `LLAMASWAP_DEBUG` or `LLAMA_SWAP_DEBUG` set to `1`/`true`/`yes`/`on`; off by default — then nothing is written, not even the file): one line per event, truncated at every setup — resolved config (`url`, `provider`, `apiKey=set|none` — never the key), a WARNING when a config file defines the same provider (with its `baseURL` — the endpoint messages really go to), models fetched, the provider branch taken with its effective `baseURL`, and the registered model IDs. Written to `<data>/opencode/log/llamaswap.log` via `logLine()`; added to debug "model list loads but sending a message 404s".
- **Tools**: `llamaswap_models` (list all with loaded/unloaded status from `status.value`), `llamaswap_status` (`/running`, formatted: state + TTL, never the `cmd` blob), `llamaswap_unload` (`/unload` GET endpoint)

## Constraints

- **Runtime import of `@opencode/plugin` is fine here** (V2 injects the SDK into local plugin directories); the old V1 constraint about `import type` only applied to `file://` single-file plugins.
- Transform callbacks must stay synchronous and cheap; external data (the model list) is fetched before the transform and captured in it.
- `.env` stays gitignored and must never be committed; it holds the test instance API key.
- One clone per PC: env vars are process-global and tool names would collide across instances.
- `llama-swap/` is a vendored upstream clone (gitignored) used as API reference: `internal/server/api.go` (handleListModels/handleRunning), `docs/kb/guides/model-runtime/capabilities-and-model-listings.md`.
