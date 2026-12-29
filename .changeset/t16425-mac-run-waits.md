---
id: t16425-mac-run-waits
tasks: [T16425]
kind: perf
summary: The scheduled macOS run waits for a joint branch and skips a commit main has left
---

A scheduled run ends while the CI run of a `train/` or `release/` branch is unfinished, and
when its Mac build starts on a commit that is no longer the tip of main. A manual run always goes.
