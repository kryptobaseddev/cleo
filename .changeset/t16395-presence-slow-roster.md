---
id: t16395-presence-slow-roster
tasks: [T16395]
kind: fix
summary: 'The cloud listener waits up to 10 seconds for the local AgentMBX mailbox list instead of 3, tries again after a minute when that read fails, and logs the real cause (list-agents-timeout, list-agents-missing or list-agents-failed), so a busy computer no longer makes its agents look stale in Cleo Nexus.'
---
