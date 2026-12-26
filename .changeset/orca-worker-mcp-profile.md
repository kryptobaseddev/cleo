---
id: orca-worker-mcp-profile
tasks: [T15081]
kind: feat
summary: "Workers launched through Orca worker-start now load only the MCP servers in their profile, written into the task worktree"
---

Orca's `worker-start` carries no harness flags, so a worker it launched
started every configured MCP server even after native spawns got a profile
(T15065). CLEO now writes the profile into the task worktree before each
worker-start:

- **Claude Code:** `allowedMcpServers`, by server name only (no argv, so no
  secret in a server's arguments is copied), in `.claude/settings.local.json`,
  kept out of git by a self-ignoring `.claude/.gitignore`. User, project,
  plugin and claude.ai servers outside it stay off. A settings file or
  `.claude/.gitignore` CLEO did not write is left alone and the profile is not
  applied.
- **Codex:** `[mcp_servers.<name>] enabled = false` for every other server
  in a worktree `.codex/config.toml`; a `.codex/` CLEO creates ignores
  itself. A worktree with its own `.codex/config.toml` keeps it and the
  profile is not applied.
- **OpenCode, Grok:** no worktree-level selection yet; reported as not applied
  (follow-up T15099).

The AgentMBX mailbox is found by its `agentmbx` command, never by name, and is
never turned off (native Codex spawns now keep it the same way). The Orca spawn
result reports what loaded in `data.workerMcp`. Worktree disposal treats these
profile files as regenerable when they hold exactly the bytes CLEO writes, so
they never keep a finished worktree on disk.
