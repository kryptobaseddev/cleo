---
id: t15908-goal-start-wires-harness
tasks: [T15908, T15825]
kind: feat
summary: "cleo goal start connects the harness's end-of-turn hook itself, and the holder of the project office can start goals."
---

`cleo goal start` now installs the Stop hook of the harness the goal runs in, in the same call, and reports it under `data.wiring`. With `--session` it wires the target's harness, not the caller's. A repeat start changes nothing, and `cleo goal install` stays as a repair command. A step only a person can take is named before the run begins: trusting the hook in Codex, or relaunching Kimi from its own home. A harness whose turns cannot reach the goal is refused before any run exists.

A session that holds the project office may start a goal, as AgentMBX's live lead already could. A refused `--session` start now says whether the caller's authority or the target session failed, and how to fix that half. Starting for a session that is not bound to CLEO is now refused.
