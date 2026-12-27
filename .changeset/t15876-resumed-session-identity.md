---
id: t15876-resumed-session-identity
tasks: [T15876]
kind: fix
summary: Resumed conversations refuse crossed session bindings. Session status shows the binding source or how to start a session when unbound. A session started with an --agent name other than CLEO_AGENT_ID still resolves for the agent that started it, a start never takes over the binding of another live session, and the native client leaves every unproven caller to Node. A start by name in another live session's conversation leaves the conversation there and prints the name to export. Where an older release already moved it, a plain write is refused with the command for each choice, reads say the binding is disputed, and a binding CLEO cannot judge names the acting agent on each write. A session written while another caller's start is open on the same connection survives that start's refusal. An inherited CLEO_SESSION_ID that names another caller's session no longer closes its worker record, renews its lease or signs its audit rows, and refusals print commands that work as printed. A named agent can end its session when AgentMBX is installed but was never set up.
---
