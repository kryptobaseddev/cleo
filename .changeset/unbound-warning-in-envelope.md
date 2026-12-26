---
id: unbound-warning-in-envelope
tasks: [T14866]
kind: fix
summary: "In JSON mode the no-session-bound warning is a W_SESSION_UNBOUND entry in meta.warnings instead of a stderr line, so cleo output piped into jq with 2>&1 parses"
---

Agents piping `cleo add ... 2>&1 | jq` got a `[cleo] warning: no session is bound` line in front of the envelope and JSON.parse failed (AgentMBX Dev, 2026-12-13). JSON mode now puts the notice in the envelope's `meta.warnings` and writes nothing to stderr. Human mode keeps the one stderr line; `--quiet` drops it.
