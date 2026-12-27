---
id: t15932-dead-lease-holder
tasks: [T15932]
kind: fix
summary: Replace a writer lease at once when its holder was killed or its pid was reused.
---

A CLEO process killed while it held the store's writer lease no longer makes the next command wait 30 to 60 seconds or fail. A lease whose process id now belongs to another program, as after a restart, is reclaimed instead of blocking every later open. A running holder keeps its lease, however long it runs. A lease left by a killed 2026.12.19 process does not say which machine or container wrote it, so the first command waits up to a minute for it to expire, says so on stderr, and then returns complete data. When a running process holds the store and part of an answer cannot be read, every read command (the session board, resume, briefing, focus, next, show) fails with E_LEASE_UNAVAILABLE instead of leaving that part out. A write that goes on without a refused read, and `cleo doctor`, carry a W_LEASE_UNAVAILABLE warning.
