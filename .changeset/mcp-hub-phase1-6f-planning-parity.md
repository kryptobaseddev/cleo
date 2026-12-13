---
id: mcp-hub-phase1-6f-planning-parity
tasks: [T14848]
kind: feat
summary: "cleo-rpc and stdio MCP expose 25 planning and structure ops (relations, dependency checks, sagas, AC listing, WorkGraph views, bulk intake, RCASD stages) with real params, pipeline.stage.reset approval-gated, and a throwing resolveSession now fails closed for every op"
---

Unified MCP Hub Phase 1.6f (Kimi Dev parity audit, Section 2a, PR C).

- Registry: `mcpExposed: true` on `tasks.relates`, `tasks.relates.add`,
  `tasks.relates.add-batch`, `tasks.relates.remove`, `tasks.deps.validate`,
  `tasks.deps.tree`, `tasks.saga.create|add|detach|list|members|rollup`,
  `tasks.req.list`, `tasks.rollup`, `tasks.frontier`, `tasks.label.list`,
  `tasks.add-batch`, `tasks.reparent`, `tasks.reorder` and
  `pipeline.stage.validate|history|guidance|record|skip|reset`.
  `CLEO_RPC_REMOTE_OPERATIONS` goes from 26 to 51; stdio `tools/list` from 28 to 52.
- Real params: `tasks.relates` (`direction`, `type`, `includeDependencies`),
  `tasks.relates.add` (`relatedId`, `reason`), `tasks.reparent` (`newParentId`)
  and all six `pipeline.stage.*` ops (previously `params: []`) now declare what
  their domain handlers read. Gateway SDK regenerated (`gen:sdk`).
- `pipeline.stage.reset` is `mcpApprovalRequired` (signed confirm ticket over
  cleo-rpc, never served over stdio). `tasks.saga.list` and `tasks.label.list`
  refuse any params over cleo-rpc.
- PR #3105 nit: a `resolveSession` that throws or rejects is treated as a stale
  session, so every op (session-bound or not) is refused `session-unbound`
  instead of running on the host's ambient session.
- Deferred (host-only for now): `session.*` (the host binds sessions through
  `resolveSession`), `tasks.req.add|replace` (stores host-executable gate
  commands), `tasks.done` and `review.*` (new registry ops), `tasks.decompose`,
  `tasks.analyze`, `check.gate.run`, compliance/manifest, worktree/PR status and
  archive/restore.
