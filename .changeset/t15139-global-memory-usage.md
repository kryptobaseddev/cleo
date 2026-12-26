---
id: t15139-global-memory-usage
tasks: [T15139]
kind: fix
summary: Report how a project applied an owner-wide memory and distinguish retrieval from application.
---

Use cleo memory usage-report <id> --task <id> --scope global --used true or false. Compact hits keep their global scope. Inspect recorded retrievals, unreported memories, explicit use and confirmed outcomes separately with cleo brain quality --scope global. Existing project receipts retain their format.
