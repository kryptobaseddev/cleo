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
- `cleo show` keeps the acceptance criteria text. `cleo focus` keeps blockers,
  the ready wave and every STOP, HOLD and blocker note verbatim, however old.
  Ordinary notes are counted, with the command that prints them.
- `cleo orchestrate status` lists live workers and a stopped count; `--all`
  prints the stopped ones.
- `cleo focus <id> --full` skips the automatic token ceiling for everyone.
- The native seat check makes one `agentmbx` call. If it times out, the read
  uses the normal output and says so with `W_LEAD_SEAT_TIMEOUT` in
  `meta.warnings`.
