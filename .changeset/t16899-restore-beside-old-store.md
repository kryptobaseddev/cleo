---
id: t16899-restore-beside-old-store
tasks: [T16899]
kind: fix
summary: "`cleo cloud restore` into a folder without a `cleo.db` no longer passes by an old database or replaces files and databases of its own."
---

An old `tasks.db`, `brain.db` or `conduit.db` with data, or any other database with data the snapshot does not have, stops the restore and is named. With `--force` the restore goes on beside an old database, which stays where it is, after a safety backup that is checked and named. Files in `.cleo` that were never synced, or were edited after the last sync, are kept and named, and so is a database that Git tracks. The restore looks again after the download, so what an older CLEO writes meanwhile is not lost.
