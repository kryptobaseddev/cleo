---
id: t16074-reuse-pr-run
tasks: [T16074]
kind: perf
summary: Main CI can take over a pull request's full test run of the same tree, and a stable cut requires a recent full run.
---

A main push looks up the CI run of the pull request it merged. When that run tested exactly the same tree in full, main can take its result over instead of repeating it. Until the repository variable `CI_REUSE_PR_RUN` is `on`, main still runs everything and compares both results. Any doubt means a full run.

`release.stableFullRunMaxAgeHours` in `.cleo/project-context.json` makes a stable `cleo release cut` refuse a commit whose last full test run is older. Projects that do not set it see no change.
