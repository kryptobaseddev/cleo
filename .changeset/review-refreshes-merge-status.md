---
id: review-refreshes-merge-status
tasks: [T14817]
kind: fix
summary: "cleo review verdict and request start the merge sweep at once, so cleo/merge-close and merged-PR closure follow the verdict"
---

The `cleo/merge-close` status and the closure of a merged PR's tasks were refreshed
only by a detached sweep that a read command (briefing, next, current, show,
release) started, at most every 5 minutes. A verdict recorded after the last sweep
left the status saying "no verdict" for hours (Axiom #3090, #3086), and a merged
PR whose last verdict came after the merge waited for the same chance.

`cleo review verdict` (counted verdicts, not shadow ones) and `cleo review
request` now start the same detached sweep (`cleo done --from-merge all`)
immediately, without the 5-minute claim. The sweep still takes its store lock, so two
starts never run two sweeps. The start happens only in a project with
`evidence.ciSatisfies`, with `gh` credentials, outside CI, vitest and git hooks, and
never from a CLI built in a worktree; it never fails the verdict. The start logic is
now one module, `cli/merge-sweep-spawn.ts`, used by both paths.
