---
id: t16351-mail-route-text
tasks: [T16351]
kind: fix
summary: The protocol text names project AgentMBX as the way to message another agent
---

The protocol text and the ct-cleo skill now say how to reach another agent: project AgentMBX first, and without a mailbox the task result and a newly named assignment. Running in Orca is no request for Orca's mail; Orca workers still hand their final report to the CLEO bridge. Subagents and teammates of one harness session use its built-in message tool or return the result. The start text of every worker, also one started through Orca, names AgentMBX for questions and blockers during the work, and a task note when there is no mailbox or lead address. The description of ct-cleo matches a request to message another agent.
