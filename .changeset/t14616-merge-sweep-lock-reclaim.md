---
id: t14616-merge-sweep-lock-reclaim
tasks: [T14616, T14840]
kind: fix
summary: "Reclaim merge-sweep.lock immediately when the local holder PID is dead or recycled (mismatched process start time), release the lock on exit/error/signals, report reclaimed locks in the sweep result, and include holder PID and lock age in skippedReason."
---
