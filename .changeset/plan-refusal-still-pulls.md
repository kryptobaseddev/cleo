---
id: plan-refusal-still-pulls
tasks: [T16225]
kind: fix
summary: when Cleo Nexus takes no new changes without a plan, cleo cloud sync still receives, and says what to do
---

Cleo Nexus can refuse new changes when the workspace that owns a project has no
running plan. Before, that refusal ended the sync of the stream before its pull,
so the device also stopped receiving. Now the push is reported as refused, with
the way to the billing page, and the pull runs. The changes stay on the device
and go out with the next sync after a plan runs.
