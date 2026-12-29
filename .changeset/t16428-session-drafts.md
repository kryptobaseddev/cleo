---
id: t16428-session-drafts
tasks: [T16428]
kind: feat
summary: A draft that changes a session read runs the Continuity Gate reads; a red Type Check stops a pull request run
---

Three members of a joint branch broke only there, because a draft skipped every heavy job.
A draft that changes resume, board, briefing or session reads now runs the build, the reading
scenarios of the Continuity Gate and the session tests. A pull request that does not type-check
ends its run at once and gives its runners back.
