---
id: t15932-dead-lease-holder
tasks: [T15932]
kind: fix
summary: Replace a writer lease at once when its holder was killed or its pid was reused.
---

A CLEO process killed while it held the store's writer lease no longer makes the next command wait 30 to 60 seconds or fail. A lease whose process id now belongs to another program, as after a restart, is reclaimed instead of blocking every later open. A running holder keeps its lease, however long it runs. The first command after upgrading from 2026.12.19 no longer waits a minute for a holder that was killed. `cleo briefing` and `cleo resume` fail with E_LEASE_UNAVAILABLE instead of leaving out decisions, lessons or owner questions when another process holds the store, and any other command that goes on without a refused read carries a W_LEASE_UNAVAILABLE warning.
