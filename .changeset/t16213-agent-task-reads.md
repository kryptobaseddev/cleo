---
id: t16213-agent-task-reads
tasks: [T16213, T15603]
kind: fix
summary: Agents can query task rollups, ready and blocked work, and completion criteria through MCP and cleo workgraph.
---

Use workgraph rollup, frontier, or completion for the same scoped reads as MCP. Completion omits audit history by default and honors a relation depth of zero. Task discovery includes the supported batch, decomposition and scope reconciliation operations.
