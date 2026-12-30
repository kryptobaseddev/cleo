---
id: t16639-small-takeover
tasks: [T16639]
kind: fix
summary: "`cleo goal resume` answers in at most 8192 bytes beside the owner's text, also for a goal with hundreds of criteria: the next step, the outcome, every rule that binds from the first step, the counts and the first open criteria. What is left out is named. `cleo goal resume --full` prints everything, for the session that holds the goal; it takes over like `cleo goal resume`. A rule in a goal contract that has a colon in it, such as `- Never change the API: other teams use it`, was dropped silently and is read now. CLEO also reads `autonomy.decide`, `autonomy.decide_threshold` and `owner: true` of a human check in a goal contract, and the hand-over names every key of the contract that CLEO does not know. When the session that holds the goal may still work, the refusal names `cleo goal resume --from` and says how to confirm that the session is lost."
---
