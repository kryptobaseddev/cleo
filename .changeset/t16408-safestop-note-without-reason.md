---
id: t16408-safestop-note-without-reason
tasks: [T16408]
kind: fix
summary: cleo safestop stores the note it is given, or fails and says what became of it
---

`cleo safestop --handoff "<text>"` without `--reason` printed the help, exited 0 and stored nothing. The reason is only repeated in the reply, so it is now optional and defaults to `Manual safestop`. Any other flag alone runs the command too. Bare `cleo safestop` still shows the help and ends nothing.

- With `--no-session-end` the note is added to the notes of the open session; `cleo session show <id>` reads it. It was dropped with a warning. Without a session, or when it ended meanwhile, the command fails and stores nothing.
- An empty or blank note is refused before anything is ended. It ended the session without a note.
- When the session end fails, a safestop with a note fails with the code and fix of that end, and says whether the note is stored and whether the session ended. It reported success with a warning.
- `cleo safestop --handoff -` fails when the session does not end. It exited 0 without a document.
- The precompact hook is written to save the handoff document in the file it names, and to name none when the safestop fails. It passed the file name as the note. The hook does not fire today, because nothing writes the `.current-session` file it waits for (T16411).
