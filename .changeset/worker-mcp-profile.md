---
id: worker-mcp-profile
tasks: [T15065]
kind: feat
summary: "cleo orchestrate spawn starts Claude Code and Codex workers with only the MCP servers their task needs: mbx by default, more with mcp:<server> labels"
---

Every spawned worker used to start every MCP server the user configured, one
process set per worker (robloxstudio, playwright, mbx and the rest), so a
dozen workers held dozens of copies of each.

A worker spawn now carries an MCP profile (`workerMcpServers`): the AgentMBX
server `mbx` by default, plus each server the task names with an
`mcp:<server>` label (for example `cleo update T123 --labels mcp:playwright`).

- **Claude Code:** the worker starts with `--mcp-config <file>
  --strict-mcp-config`. The file names only the profile's servers, taken from
  the user-level `mcpServers` of Claude Code's user config (never from the
  repository); mbx passes the same checks as a lead's.
- **Codex:** each server declared in `$CODEX_HOME/config.toml` outside the
  profile is turned off for the run with `-c mcp_servers.<name>.enabled=false`.
  Servers a Codex plugin provides are not in that file and stay on.

The spawn result reports what loaded and which requested servers were not
found (`data.workerMcp`). A worker never starts without its mailbox: when no
valid user-level `mbx` entry exists, a Claude worker gets no strict config,
loads every configured server as before, and `data.workerMcp.warning` (also
logged) says why. A Codex worker reads `CODEX_HOME` from its own spawn
environment, which it now also receives. Measured on one Mac with 19 Claude and 24 Codex
servers configured, peak RSS per worker fell from 1110 MB to 518 MB (Claude)
and from 1714 MB to 970 MB (Codex), medians of three runs.

Not changed: workers launched through Orca's `worker-start`, which cannot
carry launch flags yet, and lead spawns, which already load only the runner
and mbx.
