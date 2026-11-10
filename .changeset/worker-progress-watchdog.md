---
id: worker-progress-watchdog
tasks: [T14362]
kind: feat
summary: "A worker progress watchdog mails the lead once when a live worker makes no commit, gate or manifest progress for 20 minutes, and runs whether or not brain.autoCapture is on"
---

The heartbeat watchdog only asks whether a worker process is alive, and it
runs only with `brain.autoCapture` on. The new progress patrol
(`orchestrate/progress-watchdog.ts`) asks whether the worker is moving. Each
minute it fingerprints every live, task-bound worker: the head of its
`task/<id>-*` or `feat/<id>-*` branch, the task's last evidence-gate write and
its newest linked manifest entry. A fingerprint unchanged for 20 minutes sends
one `agentmbx send --kind alert` to the worker's lead (`metadata.leadMailbox`).
Fresh progress re-arms it; a failed send retries on the next tick, and the
idempotency key prevents duplicates. It never reads or writes brain.db.
