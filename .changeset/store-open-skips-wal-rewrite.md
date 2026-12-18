---
id: store-open-skips-wal-rewrite
tasks: [T15080]
kind: perf
summary: "Store opens no longer rewrite journal_mode on a WAL store, and path resolution no longer opens the global store"
---

`applyPerfPragmas` and `openNativeDatabase` read the journal mode first and
issue `PRAGMA journal_mode = WAL` only when the store is not already WAL (WAL
persists in the file). `getCleoDirAbsolute` no longer looks the project up in
the global registry: the result was always the `getProjectRoot` path, and the
lookup opened the global `cleo.db` three times per command. A command now opens
the global store twice (its domain handle and the cold-open lease connection)
instead of five times.
