---
id: t16277-killed-end-note
tasks: [T16277]
kind: fix
summary: cleo safestop --handoff stores its text, and the note of a session end killed before it committed reaches the next briefing
---

Two ways of ending a session dropped the note they were given.

- `cleo safestop --handoff <text>` ends the session as `cleo session end --note` does and stores the text there. It used to echo the text and store nothing. When the session is not ended, or the note not stored, `warnings` says why. A session adopted from a human's tab is no longer ended by a safestop.
- `cleo session end` saves its note before it commits. When the process was killed in between, closing the orphan now puts that note, and any next steps given, into the handoff, once. The session ends at the time the note was given, so a session that ended later keeps its place in the briefing.
- The PreCompact hooks no longer pass `--handoff` the path of a file that was never written.
