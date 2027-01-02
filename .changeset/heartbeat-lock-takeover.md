---
id: heartbeat-lock-takeover
tasks: [T15425]
kind: fix
summary: Prevent overlapping merge sweeps when an expired lock changes hands
---

A replacement lock survives a competing cleanup. Sweep, merge train, review
dispatch and census workers now coordinate creation and release with takeover.
The sweep checks the next owner's process start time before moving the old lock.
