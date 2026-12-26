---
id: t15182-process-lifecycle
tasks: [T15182]
kind: fix
summary: "Prevent duplicate warm daemon starts and wait for supervised server descendants to exit"
---

A delayed CLI request now checks the socket again under the start guard. After
SIGKILL, the server supervisor uses the remaining cleanup time to check that the
entire process group has exited.
