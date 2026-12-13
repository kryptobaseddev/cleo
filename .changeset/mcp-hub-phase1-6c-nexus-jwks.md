---
id: mcp-hub-phase1-6c-nexus-jwks
tasks: [T14846]
kind: feat
summary: "cleo-rpc gains built-in Nexus JWKS verifiers for cleo_rpc_confirm_v1 tickets and cleo_rpc_grant_v1 grants, consumed-jti caches never evict live jtis, and idempotency replays only after grant and ticket authorization"
---

Unified MCP Hub Phase 1.6c.

- New `createNexusCleoRpcVerifiers` (`@cleocode/runtime/gateway/mcp`, `nexus-jwks.ts`):
  verifies Nexus compact EdDSA JWS against `/.well-known/nexus-relay-keys.json`
  (active and retired keys, TTL cache, rate-limited single-flight refresh on an
  unknown `kid`), with exact `alg`, `typ` domain separation, `iss`, and
  `exp` / `nbf` / `iat` checks. Its `verifyConfirmTicket`,
  `verifyMutationGrant` and `getAllowedSenderKeyIds` plug straight into
  `createCleoRpcHandler`. Zero dependencies (`node:crypto` and `fetch`); never throws.
- `createCleoRpcHandler`: the consumed-jti cache sweeps expired jtis and then
  refuses new single-use ops with `replay-cache-full` instead of evicting a live
  jti; the idempotency cache sweeps expired entries before evicting the oldest.
- `createCleoRpcHandler`: a cached idempotency result is replayed only after the
  caller passes the grant and confirm-ticket checks; a legitimate retry may
  re-present the single-use jti its original call spent.
