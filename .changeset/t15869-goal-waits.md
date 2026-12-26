---
id: t15869-goal-waits
tasks: [T15869]
kind: feat
summary: Add durable external goal waits with portable outcomes and generation-fenced resume
---

CLEO now persists OpenGoal external-wait descriptors and terminal outcomes in the portable project store. The `cleo goal wait record|show|due|outcome|resume|cancel` commands provide LAFS-envelope integration for standalone goal runtimes, including exact-payload idempotent replay, one live wait per goal run, atomic supersession and abandonment, stale-writer refusal, and compare-and-swap resume across process restarts and harness transitions.

Terminal abandonment requires a real successor or a durable owner-visible reason. Abandoned waits return `E_WAIT_ABANDONED` with a successor-oriented remedy, ghost predecessors and unreadable `@file` inputs are typed errors, and cancellation cannot leave a partial outcome behind.

OpenGoal owns host evaluation and scheduling; CLEO owns descriptors, outcomes, and the per-holder generation fence. Polling remains host-side and does not spend model turns or write per-check state to CLEO.
