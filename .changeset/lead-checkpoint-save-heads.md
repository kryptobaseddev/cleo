---
id: lead-checkpoint-save-heads
tasks: [T15814]
kind: fix
summary: "Check PR heads before saving a lead checkpoint, including every PR in a declared queue."
---

If a PR moved or closed, the save stops before writing and names the command
to refresh the link. If GitHub is unavailable, the checkpoint keeps the saved
heads as unverified and resume shows the action as unconfirmed until checked.
