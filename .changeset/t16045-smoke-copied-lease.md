---
id: t16045-smoke-copied-lease
tasks: [T16045]
kind: fix
summary: The release smoke no longer waits for a writer lease it copied from the live store, and its first open now fails above 30 s, the release limit
---

`scripts/release-mac-smoke.mjs` removes the active writer leases and waiters from
its store copies; the live stores stay read-only. Each step in `results.json` states
its limit (`budgetMs`) and names a lease wait of the CLI (`leaseWait`).
