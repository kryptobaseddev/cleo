---
id: t15671-lead-compact-reads
tasks: [T15671]
kind: feat
summary: "Lead sessions get compact find, list, show, focus and orchestrate status output by default, with exact commands for the full view"
---

For a session confirmed to hold the lead seat, the commands of the lead loop
print less. Worker sessions, explicit page sizes and other transports keep
their output.

- `cleo find` and `cleo list` return five rows by default. `data.fullView`
  repeats the same filters with `--limit 0 --verbose`.
- `cleo show` prints every acceptance criterion recognised as a hold and five
  others; `moreAcceptance` counts the rest and names the `--full` command.
- `cleo focus` keeps blockers, three ready tasks (`moreReady` counts the rest),
  the newest five task notes and the newest ten recognised as a hold, in full.
  Every other note is listed by number and first line, with `[hold]` before a
  hold, and `notesState` says `partial`. `olderNotes` counts both kinds and names
  the commands that print them.
- `cleo show <id> --holds` returns every note recognised as a hold, in full, for
  any caller.
- `_withheld` in these views names withheld prose and sums the rest under `*`.
- `cleo orchestrate status` lists live workers and a stopped count; `--all`
  prints the stopped ones.
- Only the session AgentMBX names as the live lead gets this output; an epic
  lead record is not enough. The check makes one `agentmbx` call, reused for a
  minute within one process, and none for a child session, a worker role or a
  caller without a harness session id. A lead that starts a task stays the lead.
  If the check times out, the read
  uses the normal output and says so with `W_LEAD_SEAT_TIMEOUT` in
  `meta.warnings`.
