---
id: t16277-killed-end-note
tasks: [T16277]
kind: fix
summary: cleo safestop --handoff stores its text, and the note of a session end killed before it committed reaches the next briefing
---

Two ways of ending a session dropped the note they were given.

- `cleo safestop --handoff <text>` ends the session as `cleo session end --note` does and stores the text there. It used to echo the text and store nothing. When the session is not ended, or the note not stored, `warnings` says why. A session adopted from a human's tab is no longer ended by a safestop.
- `cleo session end` saves its note before it commits. When the process was killed in between, closing the orphan now puts that note, and any next steps given, into the handoff, once. The session ends at the time the note was given, so a session that ended later keeps its place in the briefing.
  The note, and each STOP or HOLD directive taken from it, starts with `[recovered from <session>, end interrupted <time>]`.
  Steps given before the session worked on do not replace the ones CLEO derives.
- `cleo safestop --handoff -` stores no note and returns the handoff document of the ended session.

Not covered (T16281): `cleo session end --stale`, the 7-day cleanup and `cleo session gc` still leave the note of a killed end behind.
