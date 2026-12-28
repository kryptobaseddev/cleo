---
id: t16213-agent-task-reads
tasks: [T16213, T15603, T16222, T16223]
kind: fix
summary: Agents can query task rollups, ready and blocked work, and completion criteria through MCP and cleo workgraph.
---

Use workgraph rollup, frontier, or completion for the same scoped reads as MCP. Completion omits audit history by default and honors a relation depth of zero. Task discovery includes the supported batch, decomposition and scope reconciliation operations.

Frontier returns 20 tasks by default. Pass pageInfo.nextCursor as --cursor or cursor with the same scope. Counts cover the full scope and each page includes all blockers for its tasks. Restart without a cursor when the graph changes. Missing dependencies appear as unknown and keep the affected tasks blocked.
