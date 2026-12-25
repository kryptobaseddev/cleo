---
id: backup-prune-and-budget
tasks: [T15784]
kind: feat
summary: "Bounded snapshot retention with open-process protection, receipted `cleo backup prune`, and session-end cooldown reuse"
---

Adds a unified snapshot retention policy and operator prune surface for project
store backups after repeated multi-GB session-end snapshots filled disk:

- **Bounded retention (AC1):** snapshot retention enforces age spacing
  (`latest`, `quarterHourly`, `hourly`, `daily`), a count cap (`backup.maxCount`),
  and a total byte budget (`backup.maxBytes`, defaulting to 5x live store size
  capped at 10 GiB), while never deleting the newest verified snapshot of any
  store role or any snapshot held by an open OS process (batch-probed and
  fail-closed on incomplete visibility). Legacy ISO-stamped snapshots and
  `safety-*` backups join the unified policy.
- **Supported prune command (AC2):** `cleo backup prune --dry-run` lists
  eligible snapshot sets and covered legacy `.cleo/cleo.db.bak-*` /
  `.cleo/backups/snapshot/*` files with exact sizes and covering snapshots;
  `cleo backup prune --apply` removes them and writes a durable JSON receipt
  under `.cleo/backups/sqlite/prune-receipts/`.
- **Session-end cooldown reuse (AC3):** repeated session ends within the
  short cooldown window (`backup.sessionEndCooldownMs`, default 30 minutes)
  reuse/skip a full `VACUUM INTO` copy when a verified snapshot already exists
  on disk, logging `session-end-snapshot-reused`.
