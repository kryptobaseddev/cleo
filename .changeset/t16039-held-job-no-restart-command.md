---
id: t16039-held-job-no-restart-command
tasks: [T16039]
kind: fix
summary: "cleo session job list no longer shows the command or restart hint of a job on hold; it shows the hold, its reason and the command that lifts it"
---

A job with a restart hold still printed `command` and `restartHint` beside the
hold, so an agent could restart what was deliberately stopped. Every CLI and MCP
job read now leaves both out for a held job and adds `releaseCommand`. Jobs
without a hold are shown as before, `cleo session job remove` prints a held job
the same way (without `releaseCommand`). The lead crash checkpoint
(`cleo session board --lead --crash-checkpoint`) follows the hold that stands when it
is read, and shows no command for a job the registry no longer has. The stored
checkpoint does not change, and the registry keeps the stored values.
