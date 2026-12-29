---
id: t16461-script-session
tasks: [T16461, T16468]
kind: fix
summary: 'Scripts (shell, node and others) that set CLEO_AGENT_ID and CLEO_SESSION_ID keep their session from one run to the next, also after a sign-in; before, the first write of the next run was refused with E_SESSION_UNBOUND. A script that the agent program holding the session runs is no longer refused as a second copy with E_SESSION_AMBIGUOUS, with or without a conversation id. Other conversations and agent programs are still refused.'
---
