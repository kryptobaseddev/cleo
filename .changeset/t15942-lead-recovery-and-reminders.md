---
id: t15942-lead-recovery-and-reminders
tasks: [T15942]
kind: fix
summary: Leads can recover unconfirmed work before saving their first checkpoint. CLEO warns about mismatched sessions and reminds verified leads to save missing or stale actions in ordinary commands and at turn end. A slow AgentMBX no longer stops a lead's checkpoint from updating. Recovery keeps showing the tasks a dead lead held, and every lead read counts changed, untracked and unpushed work per checkout until it is gone.
prs: [3672]
---
