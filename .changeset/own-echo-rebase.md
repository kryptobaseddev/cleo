---
id: own-echo-rebase
tasks: [T15193]
kind: fix
summary: "Share own-echo rebases across actor changes and bound checkpoint apply"
---

Consecutive own echoes can share a rewind while each actor keeps a distinct
capture frame. Apply reads ordinary inbox rows in windows and reuses parsed
small edits until their bodies change. Journal checkpoint pushes now stop
after the same apply budget as sync and refuse to snapshot past deferred work.
