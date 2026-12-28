---
id: backup-prune-and-budget
tasks: [T15784]
kind: feat
summary: "Bounded snapshot retention with open-process protection, receipted `cleo backup prune`, and session-end cooldown reuse"
---

**First session end after upgrading.** Existing snapshots have no record of
the database and WAL they covered. The first session end can therefore write a
new snapshot and rotate existing files immediately, without a preview.

- After writing a copy, time-based rotation keeps the latest copy and the
  newest copy in each of three occupied quarter hours, hours and days per
  prefix. Older copies outside those slots can go. When one `tasks-*` copy
  includes brain and conduit, older `brain-*` and `conduit-*` files predating
  every retained `tasks-*` copy can also go.
- The directory byte limit defaults to the smaller of five times the size of
  `cleo.db` and 10 GiB. A positive `backup.maxBytes` overrides this limit.
  Above it, rotation can also delete the oldest redundant `tasks-*`,
  `brain-*`, `conduit-*`, `*.snapshot-*` and `*.migration-*` sets with local
  `YYYYMMDD-HHmmss` stamps, including their metadata. Each nonempty role needs
  a newer verified copy. Pins, recovery checks and open files can leave the
  directory over budget. Incomplete process visibility stops deletion.
- Session end leaves safety sets, ISO-stamped sets, future stamps, top-level
  `.bak` files and the legacy `backups/snapshot/` directory alone. A missing
  or changed store generation, database, WAL or snapshot prevents cooldown
  reuse. An unchanged verified copy can be reused within
  `backup.sessionEndCooldownMs` (30 minutes by default, 0 disables reuse).

**Operator cleanup.** Run `cleo backup prune --dry-run` to review sizes,
coverage and the plan hash. This also considers safety and ISO sets, applies
the count limit (`backup.maxCount`, default 10), and lists legacy files only
after 30 days. Covered legacy files can go even under budget. Pre-consolidation
`*-pre-cleo.db.bak` files always stay.

Run `cleo backup prune --apply --plan-hash <planHash>` with the same retention
options. The command rechecks the plan under the snapshot lock and refuses
changes. It writes the intent under `.cleo/backups/sqlite/prune-receipts/`
before deletion, then records removals and errors. A pending receipt means
execution may have stopped partway through.
