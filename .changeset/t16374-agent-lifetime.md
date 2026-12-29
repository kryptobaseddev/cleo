---
id: t16374-agent-lifetime
tasks: [T16374]
kind: feat
summary: Every agent is persistent or ephemeral, and finished workers leave the current lists
---

A worker CLEO starts is ephemeral and named after its project and task; a lead is persistent. A lead or orchestrator can start a persistent agent with `cleo orchestrate spawn-execute <taskId> --role <name>`: it keeps its name and mailbox from one start to the next. The lifetime and role are stored on the worker record and passed to AgentMBX when it can store them; they change no permission. `cleo orchestrate status` now lists running workers and the last run of each role, and counts the rest; `cleo orchestrate status <taskId>` lists every worker of that task with its result. The number in a worker's name (`<project>-t123-2`) now counts up only while another worker has the name; the follow-up of an ended worker gets the same one. A host enrolled with Nexus also posts lifetime, role and task there, once more without them when Nexus refuses them, and reports the end of an ephemeral worker at once.
