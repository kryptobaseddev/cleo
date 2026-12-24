---
id: restore-baseline-scan
tasks: [T15581]
kind: fix
summary: "Reduce first-open work on restored projects by reusing sync row projections and avoiding redundant scans after verified index-only migrations."
---

One-shot `cleo docs fetch` leaves an upgrade pending when every file only adds
non-unique indexes with `IF NOT EXISTS`. The next ordinary project open still
takes the safety backup and checks for unsent edits. Warm processes, global
stores and upgrades with any other changes retain the ordinary open path.
When only indexes are added, the migration can reuse that initial scan if the
sync schema is unchanged and SQLite confirms the only write was the migration
journal entry. Other writes or a commit from another connection retain the
full recheck. Later indexes can reuse the baseline after a checked backfill.
The initial comparison streams row metadata and checks the live capture UIDs
once per table. This avoids searching the inherited outbox for each row on
the next open of a restored project. Each hash still uses current row values.
