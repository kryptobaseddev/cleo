---
id: t14916-affected-merged-scope
tasks: [T14916]
kind: fix
summary: tool:test-affected on a checkout of main runs the affected packages of a task whose change already merged, instead of refusing
---

`tool:test-affected` scoped its run by the checkout's diff against origin's default branch. On a checkout at origin's default branch, after the task's change had merged, that diff is empty, so it refused ("The change touches no workspace package") while `cleo complete` still asked for a run covering the merged change's affected packages.

When the diff is empty and the verify names a task, the scope is now the task's merged change, read the way `cleo complete` reads it (the carry target of the task's merge state: its own commits' files, or the merged PR's). It still fails closed with no task, an unmerged or unknown change, or a change that lists no files. Every other case (an uncommitted or branch diff, a standalone package, a workspace-wide change, test files outside the packages) is unchanged.

The receipt is bound to the change it ran for: at `cleo complete`, a `tool:test-affected` (or affected `tool:test`) result carried across the merge must have run every affected package of the change as now recorded. Implemented evidence widened after the run (another commit or another package) refuses the receipt and names the packages the run missed, instead of completing on a run that never tested them.
