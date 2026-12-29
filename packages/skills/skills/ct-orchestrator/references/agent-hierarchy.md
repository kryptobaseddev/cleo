# Agent hierarchy and lifetimes

The one place that says who is who among CLEO agents (T16374). ct-lead and ct-orchestrator point
here.

| Level | Lifetime | Name | Started by |
|-------|------|------|------------|
| Orchestrator | persistent | chosen by the owner | the owner |
| Project lead, epic lead | persistent | the project's or epic's lead mailbox | the owner or an orchestrator; an epic lead with `cleo orchestrate lead <epicId>` |
| Named role (docs, release, sync) | persistent | `<project alias>-<role>` | a lead or orchestrator: `cleo orchestrate spawn-execute T1586 --role docs` |
| Task worker | ephemeral | `<project alias>-t1586`, then `-2` | a lead or orchestrator: `cleo orchestrate spawn-execute T1586` |

Reports go up one level; decisions for the owner go up to the level that has the ask tool.

## What the lifetime means

- **Persistent**: the agent keeps its name and mailbox. A named role runs once at a time; the next
  start under the same `--role` takes the same mailbox with the mail in it.
- **Ephemeral**: the agent exists for one task. While it runs, a second worker of the task gets
  `-2`; once it has ended and its mailbox is free, the follow-up gets the same name. A worker
  cannot make itself persistent.

The lifetime is a label for lists and mail. It grants nothing: a named role runs with a worker's
session, environment and rights, and a lead's rights come from its lead record or seat.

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
