---
id: t15572-lead-hold-sources
tasks: [T15572]
kind: fix
summary: Surface unchecked queue instructions and separate project source notes on passive lead reads
---

Check each note listed in `leadTransfer.reviewHoldsOn` before relying on a saved action. An older PR receipt can match while the rest of its queue note changes. The CLI and MCP lead views now include notes from separately declared task sources and label an unavailable AgentMBX observation.
