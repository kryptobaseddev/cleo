---
id: resume-source-deadlines
tasks: [T15265]
kind: fix
summary: "Read Git, GitHub and mailbox intent concurrently in cleo resume"
---

`cleo resume` keeps Git and AgentMBX responsive while GitHub checks run.
It reuses PR and mailbox results for up to 30 seconds, checks the current
mailbox identity before reuse, and names unavailable sources in `warnings`.
The task page still comes from the current project store.
