---
id: session-list-sql-bounds
tasks: [T14860]
kind: fix
summary: cleo session list pages, orders and counts in SQL, so listing sessions no longer loads every row on a large store
---

`cleo session list` (engine `sessionList`) and core `listSessions` loaded
every session row, debrief and handoff JSON included, then sorted and sliced in
memory: the same heap exhaustion T14853 fixed for `cleo add`. The window
(`ORDER BY started_at DESC, id DESC LIMIT/OFFSET`) and the totals
(`DataAccessor.countSessions`) now run in SQL, so a default `session list`
reads 10 rows. The list is newest first (the default page used to be the first
10 rows in insertion order). Totals, `filtered`, `truncated` and the page
metadata are unchanged.
