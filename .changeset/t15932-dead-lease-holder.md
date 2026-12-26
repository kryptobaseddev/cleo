---
id: t15932-dead-lease-holder
tasks: [T15932]
kind: fix
summary: Replace a writer lease at once when its holder was killed or its pid was reused.
---

A CLEO process killed while it held the store's writer lease no longer makes the next command wait 30 to 60 seconds or fail. A lease whose process id now belongs to another program, as after a restart, is reclaimed instead of blocking every later open. A running holder keeps its lease, however long it runs.
