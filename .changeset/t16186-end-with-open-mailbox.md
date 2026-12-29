---
id: t16186-end-with-open-mailbox
tasks: [T16186]
kind: fix
summary: 'cleo session end no longer refuses when AgentMBX names this very conversation as the mailbox holder but cannot verify its process, as in a sandbox. The session ends, the mailbox stays untouched, and a warning names the command that gives it up.'
---
