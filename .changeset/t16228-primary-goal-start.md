---
id: t16228-primary-goal-start
tasks: [T16228]
kind: fix
summary: A project's own Codex agent can start a goal from an implicit or named session, and a refused worker gets a request it can run
---

`cleo goal start` refused the agent of a Codex conversation when CLEO had opened its session by itself, or when its named session had that one as parent. Codex tells its own agent from its subagents, so such a session now starts goals in its own conversation with `CLEO_AGENT_ROLE=lead`, and nothing has to be ended. Sessions a spawn recorded and native subagents stay refused. A worker's refusal names the goal, a task that exists, the lead and one `cleo ask` command.
