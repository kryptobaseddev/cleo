---
id: t15882-project-sync-age
tasks: [T15882]
kind: fix
summary: Show the last successful project sync separately from the last data transfer on lead recovery.
---

An idle sync that reaches the server head refreshes the sync time. Earlier transfer receipts remain readable. Partial and unsuccessful runs leave both times unchanged.
