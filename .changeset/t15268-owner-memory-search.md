---
id: t15268-owner-memory-search
tasks: [T15268]
kind: fix
summary: Find owner memories across projects when the search words appear apart.
---

A search for MCP schema can find an owner lesson about an MCP tool schema without a type hint. All words must match the same record. Exact title phrases take priority, compact results keep their global scope, and the result limit stays unchanged.
