---
id: review-refreshes-merge-status
tasks: [T14817]
kind: fix
summary: "cleo review verdict and request refresh that PR's merge-close status at once, and the refresh waits for a running sweep instead of being dropped"
---

The `cleo/merge-close` status and the closure of a merged PR's tasks were refreshed
only by a detached sweep that a read command (briefing, next, current, show,
release) started, at most every 5 minutes. A verdict recorded after the last sweep
left the status saying "no verdict" for hours (Axiom #3090, #3086), and a merged
PR whose last verdict came after the merge waited for the same chance.

`cleo review verdict` (counted verdicts, not shadow ones) and `cleo review
request` now start a detached refresh of their own PR at once
(`cleo done --from-merge <pr>`: an open PR's `cleo/merge-close` status, a merged
PR's closure), without the 5-minute claim and without sweeping every other PR. If a
sweep already holds the store lock, the refresh waits for it (up to 5 minutes) and
then runs, so a verdict's refresh is never dropped. The start happens only in a
project with `evidence.ciSatisfies`, with `gh` credentials, outside CI, vitest and
git hooks, and never from a CLI built in a worktree; it never fails the verdict. The
start logic is one module, `cli/merge-sweep-spawn.ts`, used by the lazy all-PR sweep
too.
