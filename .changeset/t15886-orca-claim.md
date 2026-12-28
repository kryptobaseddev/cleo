---
id: t15886-orca-claim
tasks: [T15886]
kind: fix
summary: Release the assigned task lease on a verified Orca worker report
---

A second worker can claim the task immediately after the first worker's verified
report. The release records the session, dispatch and claim epoch in the same
transaction as the report and its delivery record. Delayed and replayed reports
cannot release a newer grant. Worktree custody and acceptance stay independent.
