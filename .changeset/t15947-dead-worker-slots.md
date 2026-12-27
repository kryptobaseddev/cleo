---
id: t15947-dead-worker-slots
tasks: [T15947]
kind: fix
summary: Free the spawn slot of a worker that was killed, within five minutes.
---

A spawned worker that was killed in a crash kept its agent-session slot for up to 30 minutes, so a recovered lead could be refused every spawn. Its slot is now freed, and its session recovered like any other dead session, once its recorded process is proven gone and nothing renewed it for five minutes. A running worker, one that is still starting, a reused or unreadable process and one on another host keep their slot until it expires. A refused spawn names who holds the slots, for how long, and when the next one is freed.
