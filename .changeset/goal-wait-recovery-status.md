---
id: goal-wait-recovery-status
tasks: [T15955]
kind: fix
summary: "Read the saved status with cleo goal wait show or error.details.waitStatus after resume or cancel is refused. A retained outcome can belong to a wait that already resumed. Closed waits no longer suggest replaying their current generation."
---
