---
id: cleo-depends-on-agentmbx
tasks: [T14980]
kind: feat
summary: "@cleocode/cleo declares agentmbx ^0.5.69 as a regular dependency, inside its tested range ^0.5.67"
---

`@cleocode/cleo` now declares `agentmbx` (`^0.5.69`) as a regular
dependency (ADR-100, D11258, D11271). agentmbx 0.5.69 has no runtime
dependencies, so cleo's tree gains one package and no second zod, MCP SDK or
llmtxt. CLEO still runs the host's one agentmbx install and never installs a
second copy of the binary.
