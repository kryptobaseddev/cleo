---
id: t15908-goal-start-wires-harness
tasks: [T15908, T15825]
kind: feat
summary: "cleo goal start connects the harness's end-of-turn hook itself, and the holder of the project office can start goals."
---

`cleo goal start` now installs the Stop hook of the harness the goal runs in, in the same call, and reports it under `data.wiring`. With `--session` it wires the target's harness, not the caller's. A repeat start changes nothing, and `cleo goal install` stays as a repair command. A step only a person can take is named before the run begins: trusting the hook in Codex, or relaunching Kimi from its own home. A harness whose turns cannot reach the goal is refused before any run exists.

With `--session`, CLEO finds the target's harness from its provider bindings, agent-qualified ones included, and from lead records. When none names it, the start warns that no hook was connected and goes ahead, as before. A symlinked Claude Code or Codex hook file now stays a link, and a hook file keeps its permissions.

A session that holds the project office under a current designation may start a goal once AgentMBX answers that no other lead holds the seat. A refused `--session` start says that the caller's authority failed, not the target.
