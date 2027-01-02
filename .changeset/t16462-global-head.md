---
id: t16462-global-head
tasks: [T16462]
kind: fix
summary: cleo cloud status no longer calls a synced global store blocked, and says plainly when it was never sent
---

`cleo cloud status` looked for the global stream's head in the replica list, which never names it, so it always reported `genesis-unverified`. It now reads the head from the account. A global store that was never sent has its own reason, `never-sent`, and a warning with the command that sends it.
