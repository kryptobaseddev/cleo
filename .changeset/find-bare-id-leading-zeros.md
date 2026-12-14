---
id: find-bare-id-leading-zeros
tasks: [T14862]
kind: fix
summary: "cleo find 0852 resolves T852, and an exact bare-id hit reports its own match reason"
---

Follow-up to #3116 from AgentMBX Dev's review: a leading-zero bare id (`0852`, `T0852`) fell back to text search and now resolves the task. The exact bare-id path no longer reuses the `--id` "prefix, or substring" reason. Archived tasks are found by bare id only when the archive is included.
