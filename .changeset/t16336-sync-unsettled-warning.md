---
id: t16336-sync-unsettled-warning
tasks: [T16336]
kind: fix
summary: cleo cloud sync warns when received changes are not applied or conflicts are open
---

`cleo cloud sync` answered "synced" without a warning while received changes were
held back or conflicts were open in the store. It now carries a warning with both
counts and names the commands that show them. The exit code does not change.
