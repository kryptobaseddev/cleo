---
id: registry-lookup-kept-handle
tasks: [T15093]
kind: perf
summary: "resolveCanonicalCleoDir keeps one read-only global cleo.db handle and caches its answers until PRAGMA data_version changes, instead of opening the store on every call"
---

`resolveCanonicalCleoDir` (`@cleocode/paths`) opened the global `cleo.db` raw on
every call. It now keeps one read-only connection and caches each project's
answer on it. The cache is dropped when `PRAGMA data_version` on that
connection changes (any other connection, in this process or another,
committed) and the connection is reopened when the file is replaced or the
global store moves (another `CLEO_HOME`), so a registry change is seen by the
next lookup. `closeAllDatabases` closes it with the other store handles
(`releaseCanonicalCleoDirLookup`).

`scripts/bench/warm-requests.mjs` reports, per warm daemon request, the SQLite
handles opened and every statement run. On a copy of the cleocode store, 20
rounds of find, show, next and current from a worktree with a bound session
open no handle after the first request and run no capture-trigger,
writer-lease or clock SQL.
