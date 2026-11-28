---
id: session-end-bounded-session-reads
tasks: [T14680]
kind: fix
summary: "cleo session end no longer reads the whole sessions table after its write, which aborted at the 1.5 GB heap on a large store"
---

`cleo session end` committed the end and then read every session row, debrief
and handoff JSON included, up to six times: the `--session` lookup, the
summarization read, the debrief's session lookup, the handoff and persist
lookups, and the debrief's chain walk. On a large store the process aborted
(exit 134) at the 1.5 GB heap after the session was already ENDED.

Each of those reads now loads one session by id through the `loadSessions`
filter, and the chain walk reads one link at a time. Gate 39 gains a
`session-end-large-store` probe (2,000 ended sessions with 64 KB debriefs,
300 MB RSS ceiling) so the bound cannot regress unseen.
