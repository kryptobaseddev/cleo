---
id: local-impact-read
tasks: [T15575]
kind: feat
summary: "Local MCP agents can inspect Nexus callers and coverage with cleo_nexus_impact."
---

The local gateway advertises the existing symbol impact query, including
caller reasons, depth, coverage detail and index freshness options. Use
noRefresh to read the current index without starting a refresh.
Remote RPC access is unchanged.
