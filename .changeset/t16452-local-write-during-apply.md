---
id: t16452-local-write-during-apply
tasks: [T16452]
kind: fix
summary: A change made while a sync applies received changes no longer falls back to its older value
---

A sync applies received changes in pages and lets other commands write in between. A page did not see such a write yet, so when it touched the same field it could put an older value back. The newer value returned only after it had gone to the server and come back. The sync now records such a write before it applies the next page. If that is not possible, it leaves the rest for the next sync.
