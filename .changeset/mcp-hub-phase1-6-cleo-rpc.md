---
id: mcp-hub-phase1-6-cleo-rpc
tasks: [T14845]
kind: feat
summary: "MCP exposes 10 tasks tools (6 reads, 3 writes, approval-gated tasks.delete), a host-side cleo-rpc handler enforces R5 for remote Nexus calls, and an agentmbx/core transport seam lands"
---

Unified MCP Hub Phase 1.6 (architecture v1.3, section 5.1 and rule R5).

- `tasks.find`, `show`, `list`, `tree`, `blockers`, `next`, `add`, `complete`,
  `cancel` and `delete` now carry `mcpExposed: true`, so stdio MCP lists 13
  `cleo_*` tools (3 sentient + 10 tasks). Everything else stays default-deny.
- New `OperationDef.mcpApprovalRequired`; `tasks.delete` sets it.
- New `@cleocode/runtime/gateway/mcp` `createCleoRpcHandler`: validates
  `cleo-rpc` envelopes, applies the same `mcpExposed` filter, needs
  `cleo:read` for queries and `cleo:write` plus an owner-certified caller or a
  verified owner-signed grant for mutations (otherwise a non-waking `ask` that
  is never queued), needs a verified confirm ticket for `tasks.delete`, and
  dedupes mutate `idempotency_key` for 10 minutes. Dispatches with
  `source: 'mcp'`.
- `agentmbx.ts` gains `AgentMbxTransport` and `createAgentMbxCoreTransport`,
  an in-process adapter typed against `agentmbx/core` (`^0.5.64`). The CLI
  runner stays the default; no new dependency.
