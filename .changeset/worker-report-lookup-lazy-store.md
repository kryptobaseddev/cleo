---
id: worker-report-lookup-lazy-store
tasks: [T14687]
kind: fix
summary: "The lazy worktree census no longer opens the project store when no worktree needs proving, so commands it was spawned beside no longer wait on it"
---

T14688 made every worktree listing, prune and merged-work cleanup read the
ingested worker reports first, which opens the project store. The lazy census
runs that listing from a detached child for every registered project, so a
project with no worktrees still had its store opened in the background while
the foreground commands that started the census waited on it. The lookup now
takes the candidate checkouts and opens nothing when there are none.
