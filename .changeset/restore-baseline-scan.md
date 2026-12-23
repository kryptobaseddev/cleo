---
id: restore-baseline-scan
tasks: [T15581]
kind: fix
summary: "Reduce first-open work on restored projects by reusing sync row projections and avoiding redundant scans after verified index-only migrations."
---

The first open still takes the safety backup and checks for unsent edits.
When only indexes are added, the migration can reuse that initial scan if the
sync schema is unchanged and SQLite confirms the only write was the migration
journal entry. Other writes or a commit from another connection retain the
full recheck. Each live row read still uses its current values.
