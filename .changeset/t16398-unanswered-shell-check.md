---
id: t16398-unanswered-shell-check
tasks: [T16398]
kind: fix
summary: A lead in a shell without an agent session id is told that its lead state is not saved even when AgentMBX did not answer the first check. Until now one unanswered check kept CLEO silent for ten minutes.
---
