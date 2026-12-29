---
id: t16480-interrupted-note-visible
tasks: [T16480]
kind: fix
summary: the note of a session killed while ending shows in the briefing and in a bare resume
---

- `cleo briefing` and `cleo resume` now show the note of an end that was killed before it finished. It is in `crashedSessions`, marked `[recovered from <session>, end interrupted <time>]`, with its next steps and blockers. Until now only `cleo resume --board` brought it back. A session that left a note but no tasks is listed too, and those with a note come first.
- Both commands only read. The printed `cleo claim adopt <session>` or `cleo resume --board` moves the note into a handoff. From then on it is shown there and no longer here.
- A note is shown only when the session's process is proven gone, it was silent for five minutes and the note is at least that old, and never to a caller that names that session as its own.
- A long note is cut and ends in `…`. `noteHolds` counts each STOP or HOLD in it, and the command in `read` prints it whole.
