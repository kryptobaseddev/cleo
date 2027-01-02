---
id: t16899-restore-beside-old-store
tasks: [T16899]
kind: fix
summary: "`cleo cloud restore` into a folder without a `cleo.db` no longer passes by an old database or overwrites files of its own."
---

An old `tasks.db`, `brain.db` or `conduit.db` with data stops the restore and is named, with the two ways on. `--force` takes a safety backup first and names it. Files in `.cleo` that were never synced, or were edited after the last sync, are kept and named.
