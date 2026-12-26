---
id: t15902-resume-focus-claim
tasks: [T15902]
kind: fix
summary: Distinguish remembered work from current task ownership when resuming a session.
---

A session can remember its last task after releasing the lease. The session resume result now reports that task’s observed claim state and a read-only check. CLI and MCP claim reads now report callerState for the individual worker. Resuming neither claims the task nor renews a lease.
