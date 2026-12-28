---
id: t16195-truthful-sync-status
tasks: [T16195]
kind: fix
summary: cleo cloud status no longer reports zero lag or "ok" while received changes are not applied, local changes are not sent, the last apply failed, or this store has an open conflict. It shows the number that waits and the error, and names the conflicts on the server and in this store apart. After the upgrade a store with old open conflicts shows "attention" until they are resolved; list them with `cleo cloud conflicts`.
---
