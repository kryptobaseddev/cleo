---
id: lane-admission-fail-closed
tasks: [T14805]
kind: fix
summary: lane admission fails closed with a retryable E_SPAWN_LANE_UNAVAILABLE instead of spawning ungated, and a successful spawn reports its lane state
---

When the lane queue cannot be locked within 5s (or read/written), `cleo orchestrate spawn` now refuses with `E_SPAWN_LANE_UNAVAILABLE` (exit 75, `details.retryable: true`, `retryAfterMs`, the lock file, and a fix naming the retry and the `--override` bypass) instead of spawning past the lane cap. A successful spawn's data carries `lane` (holders, queue, load, maxPerLane, loadQueueThreshold, overridden). merge-close has a test that the worker stop runs before the worktree cleanup.
