---
id: crash-workers-doctor
tasks: [T15780]
kind: feat
summary: "cleo doctor workers lists every worker in flight at the last unclean stop with task, last reported SHA, last heartbeat, git remote push state, provider failure kind, and outcome in one read-only call"
---

After a host reboot, harness crash, or Orca restart, a resuming lead previously
had to inspect evidence folders and git remotes by hand to tell which workers
failed on provider spend/usage limits, which lost their terminal
(`ready/unverifiable` with no terminal), which came back idle, and which pushed
commits without reporting.

`cleo doctor workers` (backed by `inspectCrashWorkers` in
`@cleocode/core/sessions/crash-workers.js` and shared contracts in
`@cleocode/contracts/crash-workers.js`) joins local worker records, session
heartbeats, lead crash checkpoints, linked PR SHAs, unresolved agent error logs,
passive Orca active-worker observations, PID liveness, and git worktree/remote
refs into one read-only report. Each dispatched worker row includes its `taskId`,
`lastReportedSha`, `lastHeartbeat`, `outcome` (`done`, `failed`, `lost`,
`unknown`), `outcomeReason`, structured `failureKind` (including `usage_limit`,
`rate_limit`, `auth_error`, `context_limit`, `overloaded`, `timeout`,
`agent_unconfigured`, and `runtime_error`), and `git` state flagging
`pushedWithoutReport` when a remote branch holds unreported commits ahead of
base. The report distinguishes a gone checkout from a surviving branch. It
takes reported SHAs from worker reports and linked PRs. Bound mutations
refresh open worker heartbeats at most once a minute. Claim reads skip
worker writes.
