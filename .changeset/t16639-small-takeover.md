---
id: t16639-small-takeover
tasks: [T16639]
kind: fix
summary: "`cleo goal resume` answers in at most 8192 bytes beside the owner's text, also for a goal with hundreds of criteria: the next step, what the contract forbids, the counts and the first open criteria. `cleo goal resume --full` prints the rest and changes nothing. When the session that holds the goal may still work, the refusal names `cleo goal resume --from` and says how to confirm that the session is lost."
---
