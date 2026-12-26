---
id: t15907-passive-inspection
tasks: [T15907]
kind: fix
summary: Inspect session recovery information without extending the observer's task claims
---

Session status, show, list, find, handoff and briefing reads now leave task
leases unchanged, even on a shared MCP server or when the read fails. Ordinary
work and successful mutations continue to renew the bound worker's lease.
