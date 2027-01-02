---
id: t16493-one-waiting-refresh
tasks: [T16493]
kind: fix
summary: "Recorded verdicts start at most one waiting refresh per pull request, across processes, and a used-up GitHub limit ends a sweep at once"
---

Each recorded verdict started its own process, and all of them waited side by side
for the running sweep. Now one refresh per pull request waits and covers every
verdict recorded until it gets its turn. A waiting refresh that died, or never
started, leaves its place to the next. When GitHub refuses requests because the
limit is used up, the sweep ends, names the reset time and leaves the rest to the
next sweep.
