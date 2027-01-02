---
id: t16372-finished-worker-notice
tasks: [T16372]
kind: feat
summary: The lead gets one message when a worker ends, and an unconfirmed one is called unconfirmed
---

When a worker ends, CLEO sends its lead's mailbox one message with the status, conclusion, blocker and proof, or says that it ended without a report. The delivery is stored on the worker record under `leadNotice`. A send without an answer is marked `unconfirmed`, and `cleo orchestrate status` repeats it with the same key, five times at most. The worker no longer has to mail its final report as well. The result stays readable in `cleo orchestrate status` either way.
