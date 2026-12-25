---
id: t14981-claim-epoch
tasks: [T14981]
kind: feat
summary: Add signed task/v1 ledger mapping, durable replay, claim epochs and recovery to CLEO
---

## Task coordination contract

Every task/v1 operation maps to one canonical CLEO operation and one reverse projection. CLEO remains the ledger and AgentMBX remains the mailbox. Verified sender address and pinned host key establish attribution; signed grants bind the caller, organization, project, operation and argument digest. Claims carry the local claim epoch; the linked Nexus fence remains T14935. Take-over and force require a Nexus-signed owner delegation whose rule id and rule_operations include the requested takeover/force capability (for example tasks.claim:takeover or tasks.update:force), plus the host's registered `--owner` pin. Plain operation grants never inherit those overrides. Grant consumption records that rule id and owner id. Lead claim shapes are validated but refused until Nexus lead registration lands in T15508.

Decompose preserves the parent's claim epoch and the holder's progress, block and review state. An identical signed retry dedupes by sender, task and sequence before dispatch, so recovery creates no duplicate child and never uses the claim epoch as a write counter.

Claim mode force is additive in AgentMBX 0.5.107. CLEO projects the exact `resolveClaimMode` result, so a signed fact's mode and epoch equal the executed live-lease override. The acquire, renew and take-over forms stay byte-identical. A receiver older than 0.5.107 refuses force with `bad task.mode`; CLEO never downgrades it to acquire or take-over.

Intent, applied and refused results use stable sender, task and sequence identities. Every authenticated inbound result also reports to its task group with a stable retry key derived from the codec's project-aware task result key, including a cached replay, so redelivery cannot duplicate an orchestrator report or collide across projects. Authority replies and local reverse projections allocate from one durable cleo-rpc sender sequence per task, with listener acceptance recorded separately, so equal requester sequences cannot collide. Early mapping refusals use the same authority outbox, and shared-connection task dispatch is serialized through final outbox persistence so a peer rollback cannot erase a replied fact. Cross-host facts use the relay project slug, and a claim holder without a verified name@host AgentMBX address is refused before allocation. Generic cleo-rpc single-use grants and confirm tickets are consumed in the project store before dispatch. Final responses replay after restart. A different operation with a consumed grant is refused without another dispatch, and an unresolved pending outcome fails closed. A keyless redelivery after restart is refused before dispatch, so an authorized mutation applies exactly once.

The Nexus mutation grant rides only as an opaque compact JWS in the sealed task-body/v1 mutation_grant field. It is never read from relay-readable envelope metadata and has no metadata fallback. AgentMBX PR #561 supplies the parser; the task/v1 suite passes against its merged source as well as the default fixture.

The MCP task-metadata path requires AgentMBX >=0.5.108. Older AgentMBX installs cannot carry signed task metadata through mbx_send and must be upgraded before using this integration.

## Crash and queue recovery

Pending task/v1 rows record a listener owner and heartbeat. A stale unapplied owner is finalized as E_TASK_NOT_APPLIED only through an atomic compare-and-finalize. Ledger marking requires the row to remain E_TASK_IN_PROGRESS, so a stale refusal and a later mutation cannot both succeed. Every guarded task/v1 write sets the marker, including block, unblock and decompose on an unclaimed parent. Every self-claim mode and renewal persists a claim receipt, so recovery after a later holder needs no injected dispatch audit. A ledger-applied operation whose full result cannot be recovered terminates as E_TASK_RESULT_UNRECOVERABLE with its applied epoch and an inspect-before-retry fix; it never remains pending indefinitely. Recovery passes the original pending row creation time, so claim, progress and decompose audit and child lookups still match after redelivery. Applied recovery for release, handoff, block, unblock, done and verdict uses the marker and original operation parameters rather than current task state. Review requests are read-only and may be answered again after a crash.

Ledger-applied outcomes remain replayable after intent expiry; unapplied pending outcomes expire. This prevents a false expiry refusal after a committed mutation.

A task-pending row remains unacknowledged while later mail continues through the batch. Unknown relay pins share one forced JWKS refresh per sender key per refresh window; unresolved items stay pending and unacked without a per-item fetch storm. A Nexus key-source outage remains a distinct batch-pausing condition. Repeated caller retries preserve one reverse-projected fact and sequence. Identical local refusals coalesce for one minute by source, session, task, operation and error code; distinct failures and later windows remain durable. Responses with data.dryRun set produce no ledger marker and no applied fact.

## Verification and open evidence

The implementation is PR #3436. Verification passes 18/18 add-batch tests, 14/14 claim-session RPC tests and 66/66 task/v1 tests, including original-timestamp and expired-applied recovery, keyless restart refusal, real Nexus-signed owner-scoped take-over, T15508 lead refusal, typed stale releases, orphan recovery, non-holder block/unblock refusal, dependency-free unblock, active-holder decomposition, zero-dispatch duplicate recovery, holder progress/block/review preservation, early-refusal sequence safety and peer-rollback isolation in normal and reversed delivery order. The full workspace build passes. Architecture is 45/45.

Independent AgentMBX and CLEO security verdicts remain pending. Four-harness adversarial proof passes on Claude Code, OpenCode, Codex and Kimi; a real two-host cloud/edge run remains open.
