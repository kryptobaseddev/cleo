---
id: mcp-hub-phase1-7-host-listener
tasks: [T14849]
kind: feat
summary: "cleo cloud listen serves remote cleo_* calls from Cleo Nexus on this host over AgentMBX (cleo-rpc/v1), acking a request only after its reply is delivered; remote batch ops are capped at 50 entries and pipeline.stage.record / skip need a live caller session"
---

Unified MCP Hub Phase 1.7: the host half of the cleo-rpc loop.

- `startCleoRpcHostListener` (`@cleocode/runtime/gateway/mcp`) polls an
  injectable mailbox, opens only `cleo-rpc/v1` request mail from
  `cleo-rpc@nexus-<org>`, runs it through `createCleoRpcHandler`, replies
  (kind `reply`, idempotent per request) and acks only after the reply is
  delivered. A failed reply leaves the request unacked for the next poll; a
  failed ack is retried without a second reply. Other mail is never opened or
  acked. Unauthenticated or unparseable mail is acked and dropped without a
  reply, so forged mail is never reflected. Bounded concurrency, exponential
  poll backoff, `AbortSignal` shutdown, and log records with no bodies,
  grants or tickets.
- `createAgentMbxCoreRpcMailbox` adapts an `agentmbx/core` mailbox and only
  reports a sender key the local node verified (`trust: verified` and a
  `cloud-delegated` `signer_fp`).
- `createCleoRpcSessionResolver` gives each remote caller
  (`org/project/agent_label`) its own host session, created by its first
  mutation or session-bound op; reads never create one.
- `cleo cloud listen --org <id> --project <id> [--api-url] [--as cleo-rpc]
  [--mbx-cli --mbx-session] [--poll-ms] [--concurrency] [--once]` wires it
  together with the Nexus relay key set verifiers and the daemon gateway, and
  clears `CLEO_SESSION_ID` at start. Needs agentmbx >= 0.5.64.
- PR #3106 review nits: `tasks.add-batch` and `tasks.relates.add-batch`
  refuse more than 50 entries (`invalid-params`) before any grant or
  idempotency slot is spent; `pipeline.stage.record` and
  `pipeline.stage.skip` joined `CLEO_RPC_SESSION_BOUND_OPERATIONS`.
