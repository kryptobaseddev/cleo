---
id: t16371-finished-worker-claim
tasks: [T16371]
kind: fix
summary: The claim of a finished worker is released even if CLEO died between its stop and the release
---

Ending a worker CLEO started also ends its session, which releases the claims that session holds. If CLEO died between storing the stop and ending the session, nothing looked at the record again and the task stayed claimed until the lease ran out. `cleo orchestrate status` now finishes that step. It leaves a session alone that was used after the stop or serves another open worker, and it never ends a session a second time.
