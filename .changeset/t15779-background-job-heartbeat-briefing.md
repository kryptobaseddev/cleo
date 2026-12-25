---
id: t15779-background-job-heartbeat-briefing
tasks: [T15779]
kind: feat
summary: "Background jobs record host boot id and heartbeats, read died-with-host on reboot or stale heartbeat, and surface with restart commands in briefing"
---

After a host reboot or unclean stop, background jobs and watchers registered in
`.cleo/background-jobs.json` lacked a kernel host boot id and heartbeat
timestamp, and `cleo briefing` did not surface died jobs or their restart
commands.

- Every local job registration now records `sessionId` (owner session),
  `purpose`, `pid`, kernel host `bootId` (`/proc/sys/kernel/random/boot_id` on
  Linux, `kern.bootsessionuuid` on macOS), and `heartbeatAt`, with optional
  per-job `heartbeatTtlMs` (default 5 minutes).
- `heartbeatBackgroundJob` (`cleo session job heartbeat <id>`) and the
  `cleo run --class server` supervisor refresh `heartbeatAt` (and optional
  updated `purpose`) while a job or watcher runs.
- `probeBackgroundJob` classifies any local job whose `bootId` (or boot time)
  changed or whose heartbeat is stale as `state: "died-with-host"` (with
  `goneReason: "reboot"` or `"stale-heartbeat"`) carrying its last known
  `purpose`, never `"running"`.
- `cleo briefing` now lists unheld `died-with-host` jobs in `diedJobs` (with
  `restartCommand`, `purpose`, `sessionId`, `pid`, `bootId`, `heartbeatAt`, and
  `goneReason`) plus a `W_DIED_BACKGROUND_JOBS` warning, protected from
  envelope capping while keeping held jobs out of restart guidance.
