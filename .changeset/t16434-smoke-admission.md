---
id: t16434-smoke-admission
tasks: [T16434]
kind: fix
summary: The release Mac smoke records a full build queue as deferred instead of failing on it
---

The smoke asked `cleo run` to wait 120 s and stopped the step after the same 120 s, so exit 75 (not admitted now) never arrived and the whole smoke failed. `cleo run` now gives up after 60 s, the step after 180 s, and the receipt says `deferred: memory pressure`.
