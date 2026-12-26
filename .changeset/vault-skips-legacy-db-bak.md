---
id: vault-skips-legacy-db-bak
tasks: [T15088]
kind: fix
summary: "cleo sync enable push --scope global no longer refuses on a legacy cleo-pre-cleo.db.bak: the global vault snapshot leaves *.db.bak files out"
---

The global vault snapshot, which is also the sync genesis bundle, staged every
SQLite file in the CLEO home, including pre-consolidation backups such as
`cleo-pre-cleo.db.bak`. Their old `accounts` table has no `provider` column,
so the credential scrub failed with "no such column: provider" and the whole
push was refused. Their old schema also holds credential columns the redaction
list does not name.

The vault now excludes every `*.db.bak` file in the global home (recorded as
an exclusion in the bundle manifest). A file-exclusion key starting with `*`
matches by path suffix. Local exports (`cleo backup export`) still carry the
backups.
