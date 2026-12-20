---
id: preserve-project-replica
tasks: [T15236]
kind: fix
summary: "Keep the sync replica stable when different CLEO homes open the same store"
---

Workers using a separate CLEO home can open the same project without retiring
its replica or moving pending writes into reconciliation. Copies, restores,
and explicit device attachment still run the existing identity checks.
