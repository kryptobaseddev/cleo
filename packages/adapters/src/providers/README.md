# CLEO Provider Adapters

This directory contains the per-provider adapters that integrate CLEO with
individual AI coding harnesses: Claude Code, Codex, Cursor, Gemini CLI, Kimi
and OpenCode, plus the two SDK spawn adapters (`claude-sdk`, `openai-sdk`).
Each adapter implements the contracts defined in `@cleocode/contracts` and
delegates universal behaviour to CLEO core through the `cleo` CLI. Adapters
never reach into `@cleocode/core` internals at runtime.

The `pi/` directory is frozen: ADR-098 retires the Pi/CleoOS harness, and the
directory is deleted after a release has shipped the freeze. Until then it is
still in the source and still registered.

## Directory layout

```
providers/
├── claude-code/
│   ├── adapter.ts         # CLEOProviderAdapter implementation
│   ├── hooks.ts           # AdapterHookProvider (event-name translation)
│   ├── install.ts         # AdapterInstallProvider (filesystem wiring)
│   └── spawn.ts           # AdapterSpawnProvider
├── cursor/, opencode/, gemini-cli/
├── codex/, kimi/          # instruction files (+ Codex PreToolUse hook)
├── claude-sdk/, openai-sdk/  # SDK spawn adapters (no harness hooks)
├── pi/                    # frozen, deleted under ADR-098
└── shared/
    ├── lead-tool-strip.ts           # E_LEAD_TOOLS_UNSTRIPPED guard for lead spawns
    ├── paths.ts
    └── transcript-reader.ts
```

## Hooks

- **CAAMP** owns the event names (`packages/caamp/providers/hook-mappings.json`).
  The Claude Code, Cursor and OpenCode hook providers use `@cleocode/caamp`'s
  `toNative()` / `getProviderHookProfile()`; the Codex and Gemini CLI hook
  providers read `PROVIDER_NATIVE_EVENT_MAPS` from `@cleocode/caamp/hooks`.
- **Adapters** own the harness-specific wiring. Every target is project-local;
  the user-global `~/.claude` is never written (T13227).
- Installed hooks call only the `cleo` CLI, are idempotent to install, and never
  block the harness when they fail.

No provider installs a pre-compact hook (T16411). A compaction does not end the
session; `cleo resume` and `cleo briefing` carry the state.
