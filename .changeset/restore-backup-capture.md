---
id: restore-backup-capture
tasks: [T13755]
kind: fix
summary: "Refuse incomplete store backups before changing the live store, Docs or configuration"
---

Backup creation records the original store-open error. Restoring by ID and
checking a dry run both name missing targets and exit with E_RESTORE_PARTIAL.
A missing or failed database stops the restore before any change. If only
configuration failed, Cleo restores the verified store and leaves those files alone.
Only a Docs undo created when no live store existed may restore Docs alone.
