---
id: t16013-worker-report-delivery
tasks: [T16013]
kind: fix
summary: Show AgentMBX report relay status when recovering Orca workers
---

The worker board now includes `lastReport.mbxRelay` on matched reports. A pending relay lacks confirmation. An accepted relay has a mailbox receipt and says nothing about who read the message or approved the task. Missing or inconsistent evidence appears as unknown. Recheck the worker board when its cursor expires.
