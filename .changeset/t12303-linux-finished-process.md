---
id: t12303-linux-finished-process
tasks: [T12303]
kind: fix
summary: On Linux, checks no longer fail because systemd was slow to report that a finished process was gone
prs: [4159]
---

CLEO asks systemd up to three times within one second before it says that the cleanup of a check could not be confirmed.
