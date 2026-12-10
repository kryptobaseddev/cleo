---
id: publish-report-nits
tasks: [T14808]
kind: fix
summary: "worktree publish lists untracked paths and redacts credentials from git errors; a single timed-out worker report send is flagged UNDELIVERED and a spawn error is not retried as a timeout"
---

Review nits from #3074 and #3077. `publish` now warns with the paths (never contents) of untracked, non-ignored files, and strips URL credentials, GitHub tokens and Authorization values from git and gh errors. A worker report send that times out once is flagged UNDELIVERED like one that times out three times; an agentmbx spawn error such as EACCES reads as exit 126 and is not retried as a timeout.
