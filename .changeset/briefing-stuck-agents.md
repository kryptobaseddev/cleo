---
id: briefing-stuck-agents
tasks: [T14924]
kind: feat
summary: "cleo briefing flags agents that show live but look stuck: no activity for 30 min with unacked mail, or a wake that failed"
---

`cleo briefing` now reads the AgentMBX roster (read-only) and lists, in
`stuckAgents` and a `W_STUCK_AGENTS` warning line, every agent of the project
whose mailbox a live session holds but that has unacked mail and no activity for
30 minutes, or whose session was woken for work mail it never took up
(AgentMBX 0.5.66 `untaken` delivery note). A failed wake is reported as
failed, not as pending mail. Nothing shows when agentmbx is absent.
