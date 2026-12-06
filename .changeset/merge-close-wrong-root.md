---
id: merge-close-wrong-root
tasks: [T14711]
kind: fix
summary: "the merge sweep refuses, posting nothing, when the repository gh reads is another CLEO project, and reports a task this store does not hold as a mapping error instead of a failing cleo/merge-close status"
---

A merge sweep run against the wrong CLEO root judged another project's PRs
and set a failing `cleo/merge-close` status on every one ("T3684 is not a
task in this store").

- Before reading any PR, the sweep compares the tracked project identity
  (`.cleo/project.json`, legacy `.cleo/project-id`) of the checkout `gh` runs
  in with the store's own. When they differ it returns `swept: false` with the
  reason, and posts no status or comment and records nothing.
- A `Closes:`/`Refs:` line naming a task the store does not hold is a mapping
  error: the open-PR check reports `state: "unmapped"` and posts no status, and
  a merged PR's outcome is `action: "unmapped"`, with no refusal comment.
