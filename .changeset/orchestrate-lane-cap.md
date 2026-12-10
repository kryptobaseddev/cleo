---
id: orchestrate-lane-cap
tasks: [T14805]
kind: feat
summary: "orchestrate spawn caps a lane at 2 live sessions, queues spawns above load 36, and ends a finished task's worker"
---

A project (lane) runs at most `orchestrate.maxPerLane` live agent sessions
(default 2). While the 1-minute load average is above
`orchestrate.loadQueueThreshold` (default 36) every spawn waits. A spawn that
cannot start provisions nothing, takes a place in the lane's first-in-first-out
queue and exits 75 with `E_SPAWN_QUEUED`, naming the sessions that hold the lane
and `retryAfterMs`; queued spawns start in the order they asked, and a place
not retried for 15 minutes drops out. `--override --override-reason "<why>"`
bypasses both limits and writes `.cleo/audit/spawn-override.jsonl`.

When a task completes (done, merge close or the merge train) its worker record,
agent-session leases, queue place and process group are ended, once. A process is
signalled only when it started within a minute of its worker record and is not the
caller or one of the caller's ancestors.
