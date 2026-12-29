---
id: t15626-session-memory-outcome
tasks: [T15626, T14619, T16269]
kind: fix
summary: session end reports what it stored, merged, queued and refused in session memory, and never links a task to an entry that does not exist
---

Session end counted every memory item as created, whatever the extraction gate decided, linked tasks to placeholder ids of refused items, and dropped every error.

- `cleo session end` returns `memory` with the counts `created`, `merged`, `pending`, `rejected`, `linksCreated` and `errors`, and names each failed item in `warnings`. The end itself still succeeds.
- The session journal keeps the counts, and `cleo session status --session <id>` shows them for an ended session.
- A merged item links to the entry it was merged into. A queued or refused one is never linked.
- The session note is no longer offered to the brain, where it was always refused. The debrief and the handoff keep it.
