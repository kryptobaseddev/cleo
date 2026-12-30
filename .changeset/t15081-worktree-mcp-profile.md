---
id: t15081-worktree-mcp-profile
tasks: [T15081, T15065]
kind: fix
summary: '`cleo orchestrate spawn` now writes the worker MCP profile into the worktree it makes, so a Claude Code or Codex worker started there by Orca or by hand loads only AgentMBX and the servers its task names. AgentMBX is also recognised when node runs its installed script.'
---
