---
id: t15756-worker-coverage
tasks: [T15756]
kind: fix
summary: "Keep older releases pageable and review superseded dispatches without losing rechecks."
---

Reported releases older than 24 hours stay available through `finishedOmitted` without blocking a worker board recheck. Missing reports stay visible. Where an earlier runtime left an unreported retired dispatch and its exact retry is verified live or has a matching release receipt and report, inspect `superseded` and use `reviewRetries` to acknowledge that history for this snapshot. Retain the returned cursor. A new read without the cursor requires review again. No worker is released or restarted.
