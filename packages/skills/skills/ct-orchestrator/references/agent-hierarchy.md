# Agent hierarchy and lifetimes

The levels, names, addresses and what persistent and ephemeral mean are fixed in one document for
AgentMBX, CLEO and Cleo Nexus: `cleo docs fetch adr-037-project-mailbox-role-personas` in the
`agentmbx` project, section "Amendment 2026-12-29". This page says only how CLEO applies it
(T16374).

| Level | Started in CLEO by |
|-------|--------------------|
| Project lead, epic lead | the owner or an orchestrator; an epic lead with `cleo orchestrate lead <epicId>` |
| Named role | a lead or orchestrator: `cleo orchestrate spawn-execute T1586 --role docs` |
| Task worker | `cleo orchestrate spawn-execute T1586` |

- A named role runs once at a time; the next start under the same `--role` takes the same mailbox.
- A task has one worker at a time, a named role included; a second start is refused while it runs.
  Once it has ended and its mailbox is free, the follow-up on the same task gets its name.
- A named role runs with a worker's session, environment and rights; a lead's rights come from its
  lead record or seat.

## Lists

`cleo orchestrate status` lists running workers, workers whose end CLEO is still handling, and the
last run of each named role. Other finished workers are only counted, under `finishedWorkers`.
`cleo orchestrate status <taskId>` lists every worker of that task with its `result`. Each entry
carries `lifetime` and `role` (`worker` for a task worker).

## Refusals of `--role`

| Code | Meaning |
|------|---------|
| `E_INVALID_INPUT` | Not 2 to 24 lowercase letters, digits and single hyphens, or a reserved word or task id |
| `E_AGENT_ROLE_NOT_ALLOWED` | The caller is a worker, or CLEO has no record that it leads |
| `E_AGENT_ROLE_RUNNING` | The role already runs; send it the work |
| `E_AGENT_ROLE_HELD` | Another session holds the role's mailbox, or it is a lead's |

AgentMBX gets lifetime, role and task with the start message when it can store them. An older one is
named in `data.workerMail.lifetimeNote`; the start goes on and CLEO keeps them on its record.

A host enrolled with Nexus posts the three there as well, and at once when an ephemeral worker has
ended and its mailbox is free. Nexus has no "ended" status: the row turns `away` and expires after
30 seconds.
