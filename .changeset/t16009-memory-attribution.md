---
id: t16009-memory-attribution
tasks: [T16009]
kind: fix
summary: Avoid attributing an immediate spawn refusal to unrelated processes
---

When memory pressure prevents a spawn, Cleo identifies the largest consumers and asks agents to check who owns them. A simultaneous Cleo build can appear in that list. Memory limits and admission decisions are unchanged.
