---
id: task-linked-pr
tasks: [T14922]
kind: feat
summary: "cleo review link, refresh and links record a task's PRs with head, state and CI state read from gh, and flag review verdicts recorded on a head the PR no longer has"
---

The real state of in-flight work (PR head, CI state, review verdicts bound to a
head) lived only in prose. A task now records each linked PR as `pr.link` audit
rows:

- `cleo review link <pr> --task <ids>` reads the PR from gh and records its
  number, head, state and CI state on each task.
- `cleo review refresh [--task <ids>]` re-reads every linked PR and records a
  new snapshot only when the head, state or CI state changed; a PR gh cannot
  read is reported and the command exits 1.
- `cleo review links [--task <ids>]` shows each linked PR with the task's
  verdicts; a verdict recorded on a head other than the PR's current head is
  `stale`, counted in `staleVerdictCount`. Core: `linkedPrsFor` in
  `@cleocode/core/tasks/pr-link.js`, for the resume board to read.
