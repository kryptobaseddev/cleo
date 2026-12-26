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
  Linux, `kern.bootsessionuuid` on macOS), `heartbeatAt`, and monotonic
  `heartbeatUptimeMs`, with optional opt-in `heartbeatTtlMs` (default 5 min
  once opted in via `--heartbeat-ttl` or an explicit heartbeat).
- `heartbeatBackgroundJob` (`cleo session job heartbeat <id>`) and the
  `cleo run --class server` supervisor refresh `heartbeatAt` and monotonic
  `heartbeatUptimeMs` (and optional updated `purpose`) while a job or watcher
  runs.
- `probeBackgroundJob` classifies any local job whose `bootId` (or boot time)
  changed as `state: "died-with-host"` (`goneReason: "reboot"`). On the same
  boot, a verified-alive PID with a matching `pidStart` always outranks a stale
  heartbeat so non-heartbeating watchers never trigger duplicate restarts; when
  the PID is dead or unverifiable, an opt-in stale heartbeat (measured via
  monotonic uptime to stay immune to forward wall-clock jumps) reads
  `state: "died-with-host"` (`goneReason: "stale-heartbeat"`) with its last
  known `purpose`, never `"running"`.
- `cleo briefing` now lists unheld `died-with-host` jobs in `diedJobs` (with
  `restartCommand`, `purpose`, `sessionId`, `pid`, `bootId`, `heartbeatAt`, and
  `goneReason`) plus a `W_DIED_BACKGROUND_JOBS` warning, protected from
  envelope capping while keeping held jobs out of restart guidance.
