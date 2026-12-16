# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A single-file opencode plugin (`llamaswap.ts`) that auto-discovers LLM models from a llama-swap proxy server and injects them into opencode's provider config at startup. Also exposes tools for runtime model management.

Registered in `~/.config/opencode/opencode.json` as a `file://` plugin. Settings come from env vars (`LLAMASWAP_URL` or `LLAMA_SWAP_URL`, `LLAMASWAP_API_KEY` or `LLAMA_SWAP_API_KEY`, `LLAMASWAP_PROVIDER`); a `.env` file next to the plugin is loaded as a fallback (gitignored, holds the test instance URL + API key). The URL may include or omit the `/v1` suffix. The target provider defaults to `"llama.cpp"` (configurable via `LLAMASWAP_PROVIDER` env var).

Runs under `bun`.

## Testing

No test framework — smoke test with:
```sh
bun -e 'const m = await import("file://$(pwd)/llamaswap.ts"); const hooks = await m.LlamaSwapPlugin({ directory: "/tmp", worktree: "/tmp", project: {}, client: {}, serverUrl: new URL("http://localhost"), $: null }); const config = { provider: { "llama.cpp": { models: {} } } }; await hooks.config(config); console.log(Object.keys(config.provider["llama.cpp"].models).length, "models")'
```

For full integration testing, restart opencode and check the model picker.

## Key Constants

- `FETCH_TIMEOUT = 5000` (ms) — network timeout for all llama-swap requests
- `DEFAULT_OUTPUT_LIMIT = 65536` — output token limit set on auto-discovered models
- `DEFAULT_CONTEXT_LIMIT = 32768` — fallback when the model reports no context

## Architecture

- **`config` hook**: Fetches `/v1/models` at startup (with `Authorization: Bearer` when an API key is set). Context limit priority: top-level `context_length` > `context_window` > `meta.n_ctx` > 32768 — llama-swap fills those from the model's `capabilities.context` config or auto-discovers them from the loaded model. Capability mapping: `capabilities.vision` (or `architecture.input_modalities` containing `image`) → `attachment`, `capabilities.function_calling` → `tool_call`, manual `meta.llamaswap.thinking` → `reasoning` (not auto-discovered). All entries are injected (models, aliases, selectors, peers); models already in config are skipped (manual overrides win). The provider's connection (`npm: @ai-sdk/openai-compatible`, `options.baseURL` = URL + `/v1`, `options.apiKey`) is filled from env only when missing — without it every model fails with `"undefined/chat/completions" cannot be parsed as a URL`. Fails gracefully on network errors.
- **Tools**: `llamaswap_models` (list all with loaded/unloaded status from `status.value`), `llamaswap_status` (`/running`, formatted: state + TTL, never the `cmd` blob), `llamaswap_unload` (`/unload` GET endpoint)

## Constraints

- **No runtime imports from `@opencode-ai/plugin`** — only `import type` works because `file://` plugins don't get dependencies installed. The `tool()` helper is an identity function; use plain objects instead.
- Plugin type definitions live at `packages/plugin/src/index.ts` in the opencode source.
- Reference local plugin pattern: `~/.config/opencode/plugins/command-cache.ts`.
