---
id: worker-finish-group-kill-guard
tasks: [T14906]
kind: fix
summary: "worker cleanup never signals pid 0, 1, itself or its own process group; the orphan test no longer reads an empty pid as 0 and SIGKILLs the shard 2 runner group"
---

The worker-finish orphan test read the leader's stdout on exit, before it was drained; an empty read became Number('') === 0, and its finally block ran process.kill(0, 'SIGKILL'), which killed every process in the vitest group, including the CI runner step (ubuntu unit shard 2 lost runners, 55-minute timeouts, exits with no report). The test now waits for the pid line and asserts it; endTaskWorker's real signal refuses 0, 1, -1, its own pid and its own group even when ps fails.
