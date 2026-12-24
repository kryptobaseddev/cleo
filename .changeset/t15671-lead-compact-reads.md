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
- `cleo show` prints every acceptance criterion that states a hold and five
  others; `moreAcceptance` counts the rest and names the `--full` command.
- `cleo focus` keeps blockers, five ready tasks and every STOP, HOLD, "do not
  merge" and blocker note verbatim, however old. `moreReady` and
  `ordinaryNotes` count the rest.
- `cleo focus` for everyone also keeps each older note that states a hold, in
  full and past the token ceiling.
- `_withheld` in these views names withheld prose and sums the rest under `*`.
- `cleo orchestrate status` lists live workers and a stopped count; `--all`
  prints the stopped ones.
- `cleo focus <id> --full` prints every note and skips the automatic token
  ceiling for everyone.
- Only the session AgentMBX names as the live lead gets this output; an epic
  lead record is not enough. The check makes one `agentmbx` call, reused for a
  minute within one process, and none for a session that declares another role,
  works on a started task or runs in a task worktree. If it times out, the read
  uses the normal output and says so with `W_LEAD_SEAT_TIMEOUT` in
  `meta.warnings`.
