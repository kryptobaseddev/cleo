---
id: review-check-claimed-acs
tasks: [T14830]
kind: fix
summary: "cleo review check requires only the criteria the PR's Closes: line names"
---

A task delivered by several PRs could never show `cleo review check` ready on a partial PR: the check demanded a verdict for every criterion of the task, so a PR closing AC2 of a four-criterion task reported AC1, AC3 and AC4 as missing (#3095, T14775). Without `--ac`, the check now reads the PR body's `Closes:`/`Refs:` line (the merge-close parser, as the merge train does) and requires only the criteria it names for each task; a line with no criteria, an unparseable line or an unreadable body still requires all of them. The other criteria are listed as `notClaimed`. `cleo done` is unchanged: it still needs evidence for every criterion across all of the task's PRs.
