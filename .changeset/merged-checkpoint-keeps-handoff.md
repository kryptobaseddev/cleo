---
id: merged-checkpoint-keeps-handoff
tasks: [T15677]
kind: fix
summary: A merged checkpoint PR keeps the typed lead handoff, labelled stale, instead of blanking it
---

When the PR behind `--checkpoint-pr` merged or closed, the lead board, `cleo resume` and
`cleo briefing` refused the stale action but also dropped the saved record. They now keep it as
`staleHandoff`, naming the settled PR, and still show the remaining PR heads, the queue comparison and
the recheck cursor. The next linked open PR is named for inspection. The checkpoint never moves to it
until a lead saves a new one.
