---
id: t16408-safestop-note-without-reason
tasks: [T16408]
kind: fix
summary: cleo safestop --handoff works without --reason, and fails when it cannot store the note
---

`cleo safestop --handoff "<text>"` without `--reason` printed the help, exited 0 and stored nothing. The reason is only repeated in the reply, so it is now optional and defaults to `Manual safestop`. A note, `--commit`, `--dry-run` or `--no-session-end` alone runs the command.

When the session cannot be ended, a safestop with a note now fails with the error and fix of the session end. It used to report success with a warning, and the note was lost.

Bare `cleo safestop` still shows the help and ends nothing.
