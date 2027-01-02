---
id: t16655-takeover-names-missing-stop-hook
tasks: [T16655]
kind: fix
summary: cleo goal resume, session start, briefing, board and doctor say when a harness has no Stop hook that continues the goal
---

- A goal taken over into a harness without CLEO's Stop hook stood still after one turn, and `cleo goal resume` answered only with success. Its first field is now `driver`: whether the hook of this harness is there and trusted, what happens if not, and the one step for the person. `cleo session start` says the same first, as `goalDriver`, while a goal is open.
- Such a goal has the status `not-driven` in resume, briefing, board and `cleo goal status --open`, never `running`.
- `cleo doctor` has the check `goal_stop_hooks`, with one line for each installed harness; it warns while a goal is open. `cleo doctor hooks` lists Kimi and Antigravity too.
- CLEO still writes no harness file by itself: `cleo goal install --harness <name>` does that when a person runs it.
