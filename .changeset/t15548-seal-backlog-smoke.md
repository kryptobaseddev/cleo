---
id: t15548-seal-backlog-smoke
tasks: [T15548]
kind: fix
summary: The first open after an upgrade no longer takes many minutes on a store with a large unsent sync backlog. The release smoke keeps its receipt when sandbox cleanup fails, names timeouts, and leaves no snapshot worker behind.
---
