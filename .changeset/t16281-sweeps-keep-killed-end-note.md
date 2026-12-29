---
id: t16281-sweeps-keep-killed-end-note
tasks: [T16281]
kind: fix
summary: the sweeps that close idle sessions keep the note of an end that was killed
---

- `cleo session end --stale`, the 7-day cleanup and `cleo session gc` set a session's status and left the note of a killed end behind, where no briefing reads it. They now close such a session with that note, marked `[recovered from <session>, end interrupted <time>]`, and the next briefing shows it once. So does the exit of a spawned worker.
- Such a session is `ended` at the time the note was given, also under `session gc`, which marks the others `orphaned`.
- A session whose note was saved less than five minutes ago is kept, because its end may still run. `session end --stale` lists it as `liveness-unknown`.
- The store is locked for one session at a time. If one fails, it stays open with its note and those already closed stay closed.
