---
id: t15876-resumed-session-identity
tasks: [T15876]
kind: fix
summary: Resumed conversations refuse crossed session bindings. Session status shows the binding source or how to start a session when unbound. A session started with an --agent name other than CLEO_AGENT_ID still resolves for the agent that started it, a start never takes over the binding of another live session, and the native client leaves every unproven caller to Node.
---
