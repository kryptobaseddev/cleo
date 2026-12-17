---
id: task-runbooks-citation-lint
tasks: [T15039]
kind: feat
summary: "A task can carry one runbook doc (commands or queries and a Schedule line) shown by cleo show and cleo focus; new cleo docs citations flags text that cites a task, runbook, doc or path that is not there"
---

A handoff said a sweep query was "in T4012", and T4012 held no such query.
Runnable procedures now have a home: `cleo docs add <T####> --type runbook`
attaches a runbook to a task. Each fenced code block is one command or query,
and a `Schedule:` line (or a `## Schedule` section) says when to run them.
A task has one runbook, updated in place with `cleo docs update`: a second
`--type runbook` add for the same task is refused with E_DOC_DUPLICATE.
`cleo show` and `cleo focus` return the task's runbook (schedule, commands
and the fetch command) as `runbook`.

`cleo docs citations <file> | --doc <slug> | --content <text>` lints a
handoff, note or doc: it flags task ids no task carries, procedures placed in
a task that has no runbook (`the sweep query in T4012`), `cleo docs fetch`
slugs no doc has, and backticked repository paths that do not exist. It exits
2 on any finding.
