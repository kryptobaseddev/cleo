---
id: resume-source-deadlines
tasks: [T15265]
kind: fix
summary: "Read Git, GitHub and mailbox intent concurrently in cleo resume"
---

`cleo resume` keeps Git and AgentMBX responsive while GitHub checks run.
Each Git probe gets a fresh deadline. Resume keeps the epic rows it counts
and names unavailable sources in `warnings`. It reuses PR results for up
to 30 seconds and reads mailbox deliveries and task state on every call.
