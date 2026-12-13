---
id: mcp-hub-phase1-6-cleo-rpc
tasks: [T14845]
kind: feat
summary: "MCP exposes 9 tasks tools over stdio (approval-gated tasks.delete is cleo-rpc only), a host-side cleo-rpc handler enforces R5 for remote Nexus calls behind an authenticated sender, signed confirm tickets and claim-bound grants, and an async-ready agentmbx/core transport seam lands"
---

Unified MCP Hub Phase 1.6 (architecture v1.3, section 5.1 and rule R5).

- `tasks.find`, `show`, `list`, `tree`, `blockers`, `next`, `add`, `complete`,
  `cancel` and `delete` now carry `mcpExposed: true`. Stdio MCP lists 12
  `cleo_*` tools (3 sentient + 9 tasks): `tasks.delete` is approval-gated, so it is
  neither listed nor callable over stdio (`callTool` refuses it). Everything
  else stays default-deny.
- New `OperationDef.mcpApprovalRequired`; `tasks.delete` sets it.
- New `@cleocode/runtime/gateway/mcp` `createCleoRpcHandler`. It requires
  `expectedOrgId`, `expectedProjectId` and `allowedSenderKeyIds` at construction
  and `handle(envelope, { senderKeyId })`, refusing unauthenticated senders. It
  applies the `mcpExposed` filter plus an explicit remote allowlist (the 10
  `tasks.*` ops; `sentient.*` is not remotely invokable), refuses undeclared
  params, needs `cleo:read` for queries and `cleo:write` plus an owner-certified
  caller or an owner-signed mutation grant for mutations (verified claims bind
  exp, org, project, agent, and op/args when set; `single_use` grants consume
  their `jti`), otherwise a non-waking `ask` that is never queued. Approval-gated
  ops need a signed confirm ticket bound to op, args hash, caller, org, project
  and exp, consumed once. Mutate `idempotency_key` dedupes for 10 minutes; the
  idempotency and jti caches are capped at 10,000 entries. Dispatch failures
  return a generic message plus an opaque `error_id`; the raw error goes to the
  `onError` callback only. Dispatches with `source: 'mcp'`.
- `agentmbx.ts` gains `AgentMbxTransport` and `createAgentMbxCoreTransport`,
  an in-process adapter typed against `agentmbx/core` (`^0.5.64`) whose opener and
  mailbox methods may be sync or async. The CLI runner stays the default; no new
  dependency.
