---
id: t16870-model-prune-works
tasks: [T16870]
kind: fix
summary: "In a dream the model now judges stale memories before they are dropped, and can keep one. Until now this step failed without a word."
---

The model prune read a column that no store has, and the error was taken for
"nothing to do". It also ran after the step that had already dropped most of its
candidates. It now judges exactly the memories that step is about to drop, up to
50 in one call. What it keeps moves to the medium tier and stays. What it lets go
is ended under a receipt that `cleo memory supersede-rollback` takes back.

If a model is set up but gives no usable answer, no stale memory ends in that
run, and the next dream asks again. Without a model the rule decides, as before,
and the run says so.

The result of a consolidation names every step that failed in `failedSteps`.
