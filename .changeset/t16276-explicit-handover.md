---
id: t16276-explicit-handover
tasks: [T16276]
kind: fix
summary: "A helper that inherited its lead's session id and name no longer becomes that lead once the lead's program has ended. A conversation CLEO has not seen in a named session, or an agent program without a conversation id, is refused with E_SESSION_UNBOUND, and the refusal names the deliberate step: 'cleo session resume <id>'. The resume itself is refused while another conversation still holds the session's AgentMBX mailbox; it works once that program ended or gave the mailbox up. While an installed AgentMBX does not answer, the resume is refused too and can be repeated. The session's own conversation still continues by itself after a crash, a spawned worker still makes its first write by its id, and a plain script still acts in the session it names. If you restart a named agent in a new conversation, run 'cleo session resume <id>' once. The same applies once to a named agent that resumed its session under 2026.12.19, when no program is on record for it, and to a spawned worker that restarts after only its program was recorded."
---
