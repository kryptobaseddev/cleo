---
id: t15777-restart-session-binding
tasks: [T15777]
kind: fix
summary: A harness that restarts the same conversation returns to its session, also from another profile directory. A new conversation never takes a session over by agent name, lead seat or project mailbox alone. Its first write is refused and names the earlier session, with the resume command when that session's harness is proven gone.
---
