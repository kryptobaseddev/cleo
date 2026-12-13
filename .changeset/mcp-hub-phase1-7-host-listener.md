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
  reports a sender key the local node verified: `trust: verified` plus the
  real envelope `sig: { host, key, value }` (`sig.key` is the AgentMBX
  fingerprint of the signing host key; `from` must be at `sig.host`;
  `meta.sender_verification`, when present, must be `cloud-delegated`).
  `meta.signer_fp` is used only for a verified envelope with no `sig`.
- Sender keys come from the Nexus relay key set: `getSenderKeyIds()` maps
  each published `x` to its kid, its Nexus fingerprint and its AgentMBX
  fingerprint (or pin them with `--signer-key`). A key-set outage throws
  `CleoRpcKeySourceUnavailableError`: the handler re-throws it and the
  listener leaves the mail unacked and backs off instead of dropping it; a
  loaded key set without the signer still acks and drops.
- Only `cleo-rpc@nexus-<org slug>` for this org is opened (`--org-slug` /
  `CLEO_RPC_ORG_SLUG`, default `--org` when it is a slug). Batches that make
  no progress back off exponentially (no hot spin), abort stops between
  queued rows, and delivery is documented as at-least-once (idempotency and
  jti caches are per process). `http://` localhost Nexus URLs need
  `--allow-insecure-localhost` or `CLEO_CLOUD_ALLOW_INSECURE_LOCALHOST=1`.
- `createCleoRpcSessionResolver` gives each remote caller
  (`org/project/agent_label`) its own host session, created by its first
  mutation or session-bound op; reads never create one.
- `cleo cloud listen --org <id> --project <id> [--api-url] [--as cleo-rpc]
  [--org-slug] [--signer-key] [--allow-insecure-localhost] [--mbx-cli
  --mbx-session] [--poll-ms] [--concurrency] [--once]` wires it
  together with the Nexus relay key set verifiers and the daemon gateway, and
  clears `CLEO_SESSION_ID` at start. Needs agentmbx >= 0.5.64.
- PR #3106 review nits: `tasks.add-batch` and `tasks.relates.add-batch`
  refuse more than 50 entries (`invalid-params`) before any grant or
  idempotency slot is spent; `pipeline.stage.record` and
  `pipeline.stage.skip` joined `CLEO_RPC_SESSION_BOUND_OPERATIONS`.
