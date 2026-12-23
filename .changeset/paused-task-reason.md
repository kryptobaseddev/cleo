---
id: paused-task-reason
tasks: [T15588]
kind: fix
summary: "Show why a task is paused on every board page, even when its lease still says active."
---

Use stateClass to reconcile board totals. An ended session can leave
an active lease. The CLI and MCP task rows now carry pauseReason from
the same check that controls restart advice. Follow checkClaim when
present. A pause alone does not grant ownership.
