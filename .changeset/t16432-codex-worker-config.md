---
id: t16432-codex-worker-config
tasks: [T16432]
kind: fix
summary: A Codex worker can be resumed under another Codex home. The servers CLEO switches off in a worktree carry a placeholder transport, so Codex accepts the file even when that home does not define them.
---

CLEO wrote `[mcp_servers.<name>] enabled = false` for each server of the Codex home that started the worker. Resumed under a home without that server, Codex stopped with "invalid transport". Old entries are repaired at the next start of a worker in the worktree, and other content of the file stays. If the Codex config cannot be read, no entry is written and the start says that every configured server stays on.
