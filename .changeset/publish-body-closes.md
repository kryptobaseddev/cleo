---
id: publish-body-closes
tasks: [T14775]
kind: fix
summary: "cleo worktree publish opens its draft PR with a Closes: line naming the task's criteria"
---

The draft PR `cleo worktree publish` opens carried `Refs: <task> AC1`, so a merged PR bound only AC1 and the other criteria stayed unmet. The default body now reads `Closes: <task> AC1,AC2,...` from the task's own acceptance criteria and lists them; when the criteria cannot be read it names the task with `Refs:` only, never a blanket close. T14775 AC3 and AC4 are not part of this change.
