---
id: t16083-watchdog-active-run
tasks: [T16083]
kind: fix
summary: The CI watchdog no longer cancels a running full run or restarts a run that was cancelled on purpose
---

Before a retry it reads every run of the commit in that workflow. It does nothing while one
is queued or running, when a newer one exists, or when the runs cannot be read. It also reads
why GitHub cancelled each job and retries only when that was the job time limit, never after a
cancel by a person, an agent or a newer run, or for an unknown reason.
