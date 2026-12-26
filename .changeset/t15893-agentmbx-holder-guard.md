---
id: t15893-agentmbx-holder-guard
tasks: [T15893]
kind: fix
summary: AgentMBX sends refuse only a proven duplicate role holder and coalesce in-flight guard checks per client or transport
---

The AgentMBX CLI client and in-process transport now share in-flight duplicate-role
checks without caching a settled verdict. An unavailable session or store produces
one warning per check without blocking an unrelated send, while the typed
duplicate-holder refusal still stops a proven second live role holder. Later sends
recheck the role so allow, failure and duplicate states can change safely.
