---
id: t15958-skip-own-echoes
tasks: [T15958]
kind: perf
summary: Sync no longer replays its own changes when the store provably still holds them
---

An own transaction that comes back from the cloud is only marked as sequenced when it is the next one in local order, equals the local journal op for op, met no foreign write since, carries no hold or conflict, and the merge itself, asked against the state the change was written on, takes it whole as a receiver would. Everything else takes the normal path. `cleo cloud sync` reports both counts per stream as `proven` and `rebased`.
