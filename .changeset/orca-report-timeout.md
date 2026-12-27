---
id: orca-report-timeout
tasks: [T16014]
kind: fix
summary: Treat timeouts when relaying Orca worker reports as unconfirmed delivery
---

AgentMBX can store a worker report even if the sender times out. Cleo now describes delivery as unconfirmed and shows how to retry the stored report with its original key. The UNDELIVERED diagnostic code remains available to callers.
