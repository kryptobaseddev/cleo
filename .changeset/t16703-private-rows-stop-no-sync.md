---
id: t16703-private-rows-stop-no-sync
tasks: [T16703]
kind: fix
summary: Saves and goals an older CLEO had prepared to send no longer stop a moved or restored store from syncing
---

A store file that is moved or put back gets a new id when it is opened. If an older CLEO had prepared saves or goals to send, the store could then neither send nor receive. These rows stay on this computer now: they are left out of what is sent, remain in the store, and `cleo cloud sync` counts them per table. Everything else goes out as it was written.
