---
id: t16855-cut-off-start
tasks: [T16855, T16856]
kind: fix
summary: "A worker start that is cut off repairs itself, and workers from before a restart no longer block their task."
---

When the process that starts a Claude Code or Codex worker dies half-way, the next start of the
task finishes that start or takes it back. The worker runs at most once, never after its claim has
run out, and its claim is freed when it did not run. `cleo orchestrate status` never starts one. A waiting process no longer stays behind, and a
slow computer no longer loses the start signal. After a restart of the same computer the workers
from before are closed by themselves; before, each needed a command.
