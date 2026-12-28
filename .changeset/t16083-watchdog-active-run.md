---
id: t16083-watchdog-active-run
tasks: [T16083]
kind: fix
summary: The CI watchdog no longer cancels a running full run by retrying the draft run of the same commit
---

Before a retry it reads every run of the commit in that workflow. It does nothing while one
is queued or running, when a newer one exists, or when the runs cannot be read.
