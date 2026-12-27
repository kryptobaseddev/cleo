---
id: t15933-held-damaged-store
tasks: [T15933]
kind: fix
summary: "a damaged cleo.db that another process still has open is reported as damaged, with the holder and what to close before cleo doctor repair-store"
---

With a CLEO daemon running, the damaged global store was reported only as "in use" on stderr:
`briefing`, `resume` and `session start` exited 0, `maintain` failed with `E_INTERNAL`, and
every command waited 30 to 90 seconds.

- Commands now stop with `E_DB_CORRUPT`; the message names the process that holds the store, and
  the fix says what to close before `cleo doctor repair-store`.
- `briefing`, `resume`, `show`, `session board` and `session status` still answer from the project
  store, with the warning `W_DB_DAMAGED`.
- An ordinary open waits about 2 seconds for a CLEO holder to exit instead of 15, and one finding
  answers every open in the same command.
- A zero-byte store with a leftover WAL now counts as damaged. SQLite deleted that WAL, and the
  commits in it, on the next open, even while another process was still writing to it. This also
  covers `cleo upgrade --dry-run`, `cleo doctor --all-projects` and every other direct open of a
  live store: backup, vault, credential, conduit and registry reads, Studio and the native client.
- When the check for other processes fails or times out, the message says that a holder could not be
  determined instead of asking to close one.
