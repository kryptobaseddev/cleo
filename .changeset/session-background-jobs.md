---
id: session-background-jobs
tasks: [T14923]
kind: feat
summary: "cleo session job add registers a background job (loop, watcher, worker) with its command, purpose and restart hint; cleo session resume lists the jobs whose process is gone"
---

Deploy loops, cron watchers and Orca workers started outside CLEO died at a
reboot and left no record of what to restart.

- `cleo session job add --command <cmd> --purpose <why> --restart <how> [--pid <n>]`
  registers a job for the bound session in `.cleo/background-jobs.json`
  (machine-local, never committed). `cleo session job list [--gone]` and
  `cleo session job remove <id>` read and prune it.
- `cleo session resume <id>` returns `goneBackgroundJobs`: every registered job
  the machine rebooted under, or whose recorded pid no longer runs, with its
  restart hint. A job registered without `--pid` is reported gone only after a
  reboot.
