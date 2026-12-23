---
id: t15562-mailbox-check
tasks: [T15562]
kind: fix
summary: Distinguish a skipped AgentMBX check from project status on passive lead reads
---

CLI and MCP lead boards present the transfer refusal and checked handoff before historical notes. Offline reads label the skipped check as AgentMBX. The task board stays available and a passive read never grants the lead role.
