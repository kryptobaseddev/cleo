---
id: t15686-worker-recovery
tasks: [T15686]
kind: fix
summary: "Keep unreported Orca retries visible and flag released workers still listed as active."
---

The worker board keeps the retry visible even when Orca still lists the released worker as active. It flags repeated dispatch IDs as ambiguous, preserves each unreported release and refuses to reuse a conflicting roster.
