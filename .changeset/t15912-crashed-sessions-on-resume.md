---
id: t15912-crashed-sessions-on-resume
tasks: [T15912]
kind: fix
summary: Resume and briefing name crashed sessions, their unfinished tasks and the adopt command after the lead ended normally.
---

`cleo resume` and `cleo briefing` now show `crashedSessions`, with the count, unfinished task IDs and `cleo claim adopt <sessionId>`, whether or not anyone holds the lead seat. While another live session leads, `leadDecides` says that lead decides who adopts. Live sessions and sessions of unknown liveness are never offered. Bare `cleo resume` only reads. Use `cleo resume --board` to close crashed sessions and release claims of offline agents.
