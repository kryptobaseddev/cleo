---
id: t15686-worker-recovery
tasks: [T15686]
kind: fix
summary: "Keep unreported Orca retries visible and flag released workers still listed as active."
---

The worker board now names the retry following a released worker with no report. If Orca still lists a released worker as active, the board marks coverage partial and refuses to reuse a previous roster.
