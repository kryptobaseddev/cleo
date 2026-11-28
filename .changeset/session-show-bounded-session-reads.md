---
id: session-show-bounded-session-reads
tasks: [T14681]
kind: fix
summary: "The session handoff, debrief and chain reads load sessions by id, never the whole sessions table"
---

`getHandoff`, `sessionDebriefShow` (`session.debrief.show`, `cleo session show
--include debrief`) and `sessionChainShow` (`session.chain.show`) each loaded
every session row, debrief and handoff JSON included, so they could exhaust the
heap on a store with thousands of sessions, as `cleo session end` did before
#3025.

Each now reads through the `loadSessions` id filter: the handoff and debrief
read one row, and the chain walk reads one link at a time. Output is unchanged.
