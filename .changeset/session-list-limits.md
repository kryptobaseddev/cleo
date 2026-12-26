---
id: session-list-limits
tasks: [T14888]
kind: fix
summary: cleo session list --limit 0 no longer dies on a large store; a negative limit is clamped; an unlimited list is ordered by the store
---

`cleo session list --limit 0` loaded every session with its debrief and handoff
blobs and died near 5 GB building the JSON string ("Invalid string length").
A page past 50 rows is now read without the two blobs and reports
`_meta.lean` (they stay on `session show`); pages of 50 or fewer are unchanged.
A negative limit reached SQLite as "no limit" (Studio's `?limit=-1`); it is now
clamped to at least 1 in core and in the Studio route. An unlimited
`listSessions` is ordered by the store (newest first, ties by id descending)
and reads its ids in chunks under the SQLite bind limit. A test pins that the
newest-first page uses `idx_tasks_sessions_started_at`.
