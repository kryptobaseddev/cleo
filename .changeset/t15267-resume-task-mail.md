---
id: t15267-resume-task-mail
tasks: [T15267]
kind: fix
summary: Recover mailbox context for up to ten tasks in one project-scoped search during cleo resume
---

A missing, incompatible or incomplete AgentMBX reply now produces a warning while the task page stays available. Each resume checks the current mailbox lease.
