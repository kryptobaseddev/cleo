---
id: session-status-bounded-reads
tasks: [T14853]
kind: fix
summary: cleo add (and every mutation) no longer aborts with exit 134 on large stores; session enforcement reads only bound or active session rows
---

Every mutation runs session enforcement, which called `sessionStatus`, which
loaded the whole sessions table with every debrief and handoff blob. On the
axiom-app store (3.1 GB, 779 MB of session rows) an unbound `cleo add` blew the
1536 MB V8 cap and exited 134 (SIGABRT) before it could report its validation
error. `sessionStatus`, `resumeSession`, `endSession`, `endStaleSessions` and
`listSessions --status` now narrow in SQL (T14453 did the same for
`session start`). Measured on a copy of that store: 1.76 GB RSS + abort before,
328 MB RSS + the expected E_CLEO_VALIDATION after.
