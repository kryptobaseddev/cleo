---
id: named-reviewer-gate
tasks: [T14806]
kind: feat
summary: "cleo merge train holds a PR that names a reviewer (a Reviewer: line in the PR body) until that reviewer has a met verdict on the current head"
---

A PR body line `Reviewer: <agent-id>` (comma-separated for several) names who must review the PR. The merge
train skips it with "waiting for named reviewer ..." until each named agent has a counted `met` verdict on the
current head; a verdict from another agent does not release the merge, and a push makes the verdict stale. A PR
without the line behaves as before. The gate reads verdicts from the task store; a PR that names a reviewer where
verdicts cannot be read is held. (Charter 4b, Chief of Staff Dev, 2026-12-10.)
