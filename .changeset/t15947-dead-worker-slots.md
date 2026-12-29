---
id: t15947-dead-worker-slots
tasks: [T15947]
kind: fix
summary: Free the spawn slot of a worker that was killed, within five minutes.
---

A spawned worker that was killed in a crash kept its agent-session slot for up to 30 minutes, so a recovered lead could be refused every spawn. Its slot is now freed, and its session recovered like any other dead session, once its recorded process is proven gone and nothing renewed it for five minutes. A running worker, one that is still starting, a reused or unreadable process and one on another host keep their slot until it expires. That recovery also works for a worker that was started with an explicit session id and has no terminal record, and a worker that comes back while it is being closed keeps its session and claims. A progress note from a worker whose session was closed is now refused instead of being saved. A refused spawn names who holds the slots, for how long, and when the next one is freed.
