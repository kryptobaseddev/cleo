---
id: t16017-deferred-run-guidance
tasks: [T16017]
kind: fix
summary: Suggest queuing deferred commands while memory pressure is high
---

The recovery message for a deferred command now gives the current pressure, the threshold for resuming and a way to queue the command without closing other applications.
