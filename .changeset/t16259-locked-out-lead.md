---
id: t16259-locked-out-lead
tasks: [T16259]
kind: fix
summary: "A lead that ran through the upgrade from 2026.12.19 writes in its own session again. When helpers had shared the session, each of the lead's writes was refused with E_SESSION_UNBOUND and it was told to start another session, which would have left its claims and checkpoint behind; a lead that exported a name its session did not have got a second session. Now the conversation that started the session is accepted, and its exported session id means that session. Another conversation that only inherited the id and the name is still refused while no program is on record. The refusal of a session that carries claims or the checkpoint names the way back instead of a new session, and 'cleo session resume' after 5 quiet minutes now also works for a session without a name."
---
