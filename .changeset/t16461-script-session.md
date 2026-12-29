---
id: t16461-script-session
tasks: [T16461]
kind: fix
summary: 'Shell scripts that set CLEO_AGENT_ID and CLEO_SESSION_ID keep their session from one script or $(…) to the next, also after a sign-in. Before, the first write after the shell that started the session had ended was refused with E_SESSION_UNBOUND. A session that an agent program or a conversation ran still needs an explicit resume.'
---
