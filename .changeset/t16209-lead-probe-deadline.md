---
id: t16209-lead-probe-deadline
tasks: [T16209]
kind: fix
summary: Keep lead verification eligible for retry when AgentMBX times out as the process exits.
---

A read of lead state can hit its deadline just as AgentMBX exits successfully. Cleo now recognizes that timeout and uses its existing bounded verification. Writes and mailbox sends are unchanged.
