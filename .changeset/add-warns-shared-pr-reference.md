---
id: add-warns-shared-pr-reference
tasks: [T14920]
kind: feat
summary: "cleo add warns when an open task already names the same PR, branch or ticket; new cleo dedupe --pr <n> lists every task naming a PR"
---

One pull request got three tasks because each agent filed its own under a
different title, and the semantic duplicate check scores titles, not exact
keys. `cleo add` now reads the PR numbers (`PR #12`, `pull request #12`,
`/pull/12`, `#12`), conventional branch names (`task/…`, `feat/…`, `fix/…`,
`release/…`) and ticket ids (`ABC-123`, `SUP-2026-00042`) in the new task's
title and description, and warns, naming each open task that names the same
one. It never blocks the add, and a failed lookup never loses it.

`cleo dedupe --pr <n>` lists every task (any status but archived) whose title
or description names that PR, so duplicates can be folded.
