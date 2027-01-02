---
id: t15905-expired-ended-claims
tasks: [T15905]
kind: fix
summary: Recover an expired lease from an ended session on a normal claim
---

When a restored claim survived session cleanup, a different bound session can
acquire the task once its lease has expired. The takeover audit preserves both
holders. Reservations, stale epochs and uncertain holder status still block it.
