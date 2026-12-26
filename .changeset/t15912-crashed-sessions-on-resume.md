---
id: t15912-crashed-sessions-on-resume
tasks: [T15912]
kind: fix
summary: Resume and briefing name crashed sessions, their unfinished tasks and the adopt command after the lead ended normally.
---

`cleo resume` and `cleo briefing` now show `crashedSessions`, with the count, unfinished task IDs and `cleo claim adopt <sessionId>`, whether or not anyone holds the lead seat. A session active in the last 5 minutes is shown with the time it can be adopted from, and `cleo claim adopt` refuses it until then, unless it was last active before this machine booted. Task holders of unknown liveness, such as spawned workers that recorded no process, are listed apart as `unknownHolders`, with the take-over command once a lease has lapsed. While another live session leads, `leadDecides` says that lead decides. `cleo claim adopt` now moves only the named session's tasks, all of them or none, and only once: a second adopter gets an error that names the first. Bare `cleo resume` only reads. Use `cleo resume --board` to close crashed sessions and release claims of offline agents.
