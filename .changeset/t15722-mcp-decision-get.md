---
id: t15722-mcp-decision-get
tasks: [T15722]
kind: feat
summary: "Local MCP agents can read a decision by ID and check which session recorded it"
---

`cleo_memory_decision_get` reads the project by default. Set `scope` to
`global` to read the owner's main brain explicitly. Remote RPC access stays unchanged.
