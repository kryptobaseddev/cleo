---
id: t16394-typed-gate-ci-reasons
tasks: [T16394]
kind: fix
summary: The merge sweep says why CI did not prove a typed test gate and which CI step or command form fixes it; cleo req add and replace warn at creation, and pnpm --dir gates can be proven
---

A task whose typed vitest gate merged CI could not prove stayed open with only the local command to run. The waiting reason now names the cause: the argument that narrows the run, the missing job pattern, a job without the shard ending, or the missing per-file results, with a link to the short CI recipe in the merge runbook.
