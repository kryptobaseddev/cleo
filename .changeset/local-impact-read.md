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

The adapter uses the existing NexusImpactResult contract so SDK consumers
can keep reading totalImpact and affected. Each affected row has a depth.
The CLI groups those rows in impactByDepth and names the count
totalImpactedNodes. Both paths resolve the project before checking freshness
and report a stale miss as retryable unless stale answers are allowed.
