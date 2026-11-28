---
id: session-start-bounded-session-reads
tasks: [T14453]
kind: fix
summary: "cleo session start no longer reads the whole sessions table, which exhausted the 1.5 GB heap on a store with thousands of sessions"
---

`cleo session start` read every session row, debrief and handoff JSON
included, five times after its write committed: the start guard, the chain
link to the previous session, the predecessor update, the predecessor debrief,
and the briefing's last-handoff lookup. On a 2.2 GB store that exhausted the
1.5 GB heap cap after the session was already written. A heap profile of a
4,380-session store copy put 1,745 of 2,212 MB allocated in those reads.

`DataAccessor.loadSessions` now takes an optional filter (id, status, scope
type, handoff presence, newest-ended paging) that the store applies in SQL.
Session start and the briefing read only the active sessions, one session by
id, or ended sessions 50 at a time. On that store copy, session start's heap
growth fell from about 895 MB to about 75 MB. Gate 39 gains a
`session-start-large-store` probe (2,000 ended sessions with 64 KB debriefs,
300 MB RSS ceiling; 830 modules on ubuntu-latest) so the bound cannot regress unseen.
