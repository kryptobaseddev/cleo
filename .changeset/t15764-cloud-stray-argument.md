---
id: t15764-cloud-stray-argument
tasks: [T15764]
kind: fix
summary: "A stray word on cloud sync, push, pull, rotate or listen is refused before anything runs"
---

`cleo cloud sync status` ran a full `cloud.sync` (Axiom, 2026.12.19): `cloud
sync` declares no positional argument, citty parses with `strict: false`, and
the word was ignored. The same was true of `cloud push`, `cloud pull`, `cloud
rotate` and `cloud listen`.

These commands are now declared with `rejectPositionals` (strict-args), and
the lazy-command preflight refuses a positional on them with
`E_UNEXPECTED_ARGUMENT` (exit 6). The error names the word, gives the fix
`cleo cloud status`, and lists `cleo cloud sync --scope project`, `cleo cloud
sync --scope global` and `cleo cloud sync --help` as alternatives.

The preflight now also runs before the CLI's startup bookkeeping, so a refused
invocation (an unknown flag or a stray word) writes no project-encounter or
device-heartbeat row and starts no presence refresh or auto-sync.
