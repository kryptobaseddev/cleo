---
id: t16259-locked-out-lead
tasks: [T16259]
kind: fix
summary: "A lead that ran through the upgrade from 2026.12.19 writes in its session again. When helpers had shared the session, each of the lead's writes was refused with E_SESSION_UNBOUND and it was told to start another session, which would have left its claims and checkpoint behind. Now, with no program on record, the conversation that started the session is accepted. Every other conversation is still refused, also one that inherited the session id and the agent name, or that a helper had recorded. The refusal of a session that carries claims or the checkpoint names the way back instead of a new session."
---
