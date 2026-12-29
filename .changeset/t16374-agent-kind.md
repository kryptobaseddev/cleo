---
id: t16374-agent-kind
tasks: [T16374]
kind: feat
summary: Every agent is persistent or ephemeral, and finished workers leave the current lists
---

A worker CLEO starts is ephemeral and named after its project and task; a lead is persistent. A lead or orchestrator can start a persistent agent with `cleo orchestrate spawn-execute <taskId> --role <name>`: it keeps its name and mailbox from one start to the next. The kind and role are stored on the worker record and passed to AgentMBX when it can store them; they change no permission. `cleo orchestrate status` now lists running workers and the last run of each role, and counts the rest; `cleo orchestrate status <taskId>` lists every worker of that task with its result.
