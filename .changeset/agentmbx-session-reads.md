---
id: agentmbx-session-reads
tasks: [T16266]
kind: feat
summary: "Read session-bound AgentMBX mailbox snapshots and project-scoped task threads"
---

The core adapter checks the harness session and verified lease before returning mailbox counts. It marks CLI reads as snapshots and negotiates task threads with the daemon before requesting a page.
