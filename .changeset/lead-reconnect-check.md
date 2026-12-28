---
id: lead-reconnect-check
tasks: [T15959]
kind: fix
summary: "Refresh a retained lead board when the mailbox holder changes or its heartbeat becomes uncertain."
---

The passive reader fetches the full board when a recheck claims nothing changed but the lead identity or heartbeat disagrees. It keeps holds visible and reports missing evidence. The paired CLI and MCP comparison now covers a disconnect before the heartbeat timeout.
