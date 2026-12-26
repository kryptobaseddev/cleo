---
id: review-approve
tasks: [T14825]
kind: feat
summary: "cleo review approve <pr> records a met verdict for every criterion the PR names, and a reviewer's later met supersedes their own earlier unmet"
---

Reviewers kept approving on GitHub without recording CLEO verdicts (six merged PRs had none),
because recording took one packet call and one verdict call per criterion.

`cleo review approve <pr> --reason "<what in the diff delivers it>" [--task T1,T2]` now records a
`met` verdict for every criterion the PR's `Closes:`/`Refs:` lines name (or every criterion of the
`--task` ids), on the PR's current head, under the caller's own session. Each verdict goes through the
same checks as `cleo review verdict`: an author of the task is refused, and the verdict is bound to the
head and the packet. It refuses with nothing recorded when the reason is empty or the PR names no
task, stops at the first refused criterion and says what it had recorded, then prints the
`cleo review check` result and exits 1 while a criterion is still open.

A later `met` from the same reviewer (same agent id or session) on the same criterion and head now
supersedes that reviewer's own earlier `unmet` without `--answers`. Another reviewer's `met` still
has to answer it by id, so shopping for a friendlier reviewer still leaves the criterion unmet.
