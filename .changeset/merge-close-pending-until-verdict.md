---
id: merge-close-pending-until-verdict
tasks: [T15041]
kind: fix
summary: "cleo/merge-close posts pending while a criterion or named reviewer awaits a verdict, and failure only for a refused or unmet criterion"
---

The pre-merge `cleo/merge-close` status posted `failure` on every open PR
that had no verdict yet, so GitHub showed UNSTABLE on every PR and merge
watchers had to special-case a red that was not a real refusal. A criterion
with no verdict on the head, one only on an older head, or one whose text was
edited after its verdict, and a named reviewer who has not reviewed yet, now
post `pending`. `failure` stays for an unmet verdict, a verdict by the
task's own author, an unknown or unbound criterion, a `Closes:` line on an
epic or closed task, a malformed line, and an unreadable reviewer state, so a
watcher can treat it as a real red. `openChecks[].state` gains `pending`.
