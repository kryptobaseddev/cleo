---
id: t15649-lead-crash-checkpoints
tasks: [T15649, T15702]
kind: feat
summary: Persist automatic, nonblocking lead crash checkpoints with bounded recovery reads, resume previews and a recorded seat transfer once the previous lead has ended. A session CLEO started implicitly never takes that seat or starts a goal. A checkpoint action is charged once against a 5120-byte limit, and size and unlinked-PR refusals say so.
---
