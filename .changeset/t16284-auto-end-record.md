---
id: t16284-auto-end-record
tasks: [T16284]
kind: fix
summary: No sweep ends a session whose recorded program still runs; every automatic end stores its reason, command and time; resume names the commands that take the lost claims back
---

`cleo session gc` and the 7-day session cleanup looked only at age, so they could
end a session whose program was quiet but still running. Both now keep a session
while a harness, shell or worker process it recorded still runs, as
`cleo session end --stale` already did. The cleanup also measures inactivity from
the last activity instead of the start. The merge sweep does the same for the worker
sessions of a merged task, and retries on its next run.

When CLEO ends a session by itself, it stores why, which command did it (verbs and
flag names, no values) and when. `cleo session show <id>` prints this as
`autoEnd`. `cleo session resume <id>` lists under `formerClaims` the open tasks
the session lost that nobody else has claimed, each with its `cleo claim` command.
