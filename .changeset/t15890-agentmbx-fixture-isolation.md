---
id: t15890-agentmbx-fixture-isolation
tasks: [T15890]
kind: fix
summary: Isolate the AgentMBX benchmark from the parent Claude configuration directory
---

The locked AgentMBX transport benchmark now removes inherited
`CLAUDE_CONFIG_DIR` from every isolated subprocess environment. This keeps the
MCP server and prompt hook on the fixture's own `HOME/.claude/sessions` records,
restoring direct notification coverage. A regression test proves the parent
configuration is stripped while the explicit fixture and mailbox homes remain.
