---
id: lead-legacy-checkpoint-context
tasks: [T15799]
kind: fix
summary: "Recover older lead handoffs that recorded versioned paths or counts beside a PR instruction."
---

Lead resume checks the original checkpoint before separating historical context
from a single local PR instruction. The context includes a read of the original
note. A conflicting target still withholds the action. New checkpoints retain
the existing target checks.
