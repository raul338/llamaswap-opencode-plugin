# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

A single-file opencode plugin (`llamaswap.ts`) that auto-discovers LLM models from a llama-swap proxy server and injects them into opencode's provider config at startup. Also exposes tools for runtime model management.

Registered in `~/.config/opencode/opencode.json` as a `file://` plugin. The llama-swap instance defaults to `http://localhost:8090` (configurable via `LLAMASWAP_URL` env var). The target provider defaults to `"llama.cpp"` (configurable via `LLAMASWAP_PROVIDER` env var).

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
- `DEFAULT_CONTEXT_LIMIT = 32768` — fallback when no context info is in model metadata

## Architecture

- **`config` hook**: Fetches `/v1/models` at startup, parses context limits from llama-swap metadata (priority: `effective_context_per_slot` > `training_context` > configured K value > any K fallback > 32768), maps capability flags (`multimodal`→`attachment`, `thinking`→`reasoning`, `tool_calling`→`tool_call`). Skips models already in config (manual overrides win). Fails gracefully on network errors.
- **Tools**: `llamaswap_models` (list all), `llamaswap_status` (`/running`), `llamaswap_unload` (`/unload` GET endpoint)

## Constraints

- **No runtime imports from `@opencode-ai/plugin`** — only `import type` works because `file://` plugins don't get dependencies installed. The `tool()` helper is an identity function; use plain objects instead.
- Plugin type definitions live at `packages/plugin/src/index.ts` in the opencode source.
- Reference local plugin pattern: `~/.config/opencode/plugins/command-cache.ts`.
