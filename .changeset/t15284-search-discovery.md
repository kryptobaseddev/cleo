---
id: t15284-search-discovery
tasks: [T15284, T15285, T15286, T15287]
kind: fix
summary: Expose task search inputs to MCP, CLI discovery and gateway clients. Typed callers can search by ID or filters without passing empty text. MCP and gateway searches honor explicit fields and verbose requests. CLI find and list retain page counts, limits and archive scope when selecting row fields.
---
