---
id: heal-clock-hlc-index
tasks: [T15613]
kind: perf
summary: "opening a synced store no longer scans the whole change journal under the write lock"
---

Every open of a store bound to a sync replica heals its clock inside
`BEGIN IMMEDIATE`, and that read walked all of `_sync_op` and
`_sync_row_meta` while other `cleo` calls waited for the lock. Both tables now
have an index on `hlc` (a new sync-journal migration, applied once on the next
open), and the heal reads only the entries above the stored clock. The healed
clock is the same.
