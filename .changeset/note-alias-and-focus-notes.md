---
id: note-alias-and-focus-notes
tasks: [T15044]
kind: feat
summary: "cleo note <id> \"text\" appends a note (alias of update --note); unknown note-like verbs suggest it; cleo focus carries the newest five notes"
---

Agents guessed `cleo note`, which did not exist, and the unknown-command
suggestions could not reach `update --note` by spelling.

- `cleo note <taskId> "<text>"` dispatches `tasks.update` with only `notes`
  set, so the note is stored exactly as `cleo update <taskId> --note` stores it.
  An unquoted note (`cleo note T1 found the bug`) is refused, naming the stray
  words, instead of keeping only its first word; `cleo note --describe` prints
  the `tasks.update` schema.
- An unknown `notes`, `comment` or `annotate` now suggests
  `cleo note <taskId> "<text>"` and `cleo update <taskId> --note "<text>"` ahead
  of the spelling matches.
- `cleo focus <id>` returns `recentNotes`: the newest five notes, oldest first,
  omitted when there are none. `cleo show <id> --full` already returns every
  note, and its human render shows the newest five.
