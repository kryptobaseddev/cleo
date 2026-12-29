---
id: t16503-goal-driver
tasks: [T16503]
kind: fix
summary: 'Goal status says whether a host drives the goal, and goal waits number themselves'
---

`cleo goal status` adds `driver` to an unfinished run: whether a host drives it
(yes, held, no, unknown), when its last turn ended, the state of the Stop hook and the
next step. A hook that left the hook file, or that Codex has not been told to
trust, is named instead of a goal that only looks like it is running. A waiting
goal is shown as waiting. Briefing and the lead board carry `stalledSince` once
a running goal had no finished turn for 30 minutes.

`cleo goal install --harness codex` now says in its answer that Codex skips the
hook until a person trusts it, and when the file is a copy that a host rebuilds.
`cleo doctor hooks` lists the goal Stop hook per harness.

`cleo goal wait record` takes the next generation when none is given, accepts
`--wait` and `--generation`, and after a stale generation names the exact command
that works. `show` accepts `--wait`; record, show and resume return
`nextGeneration`.
