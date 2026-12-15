---
id: mcp-review-session-docs-memory
tasks: [T14879]
kind: feat
summary: "agents without the CLI can review PRs and read sessions, docs and memory over MCP and hosted cleo-rpc (22 more tools)"
---

Agents without the CLI (hosted harnesses, MCP clients) can now review PRs and read sessions, docs and memory: 22 more MCP tools (74 total) and the same 22 on the hosted cleo-rpc allowlist (73 ops).

- New ops check.review.packet, check.review.check (queries) and check.review.verdict (mutate, session-bound: it records under the caller's own session, never the host's), backed by the same core functions as cleo review packet | check | verdict.
- Read-only: session.status | list | show | find | handoff.show | briefing.show, docs.list | fetch | search | find | status, memory.find | timeline | fetch | decision.find | pattern.find | learning.find | recent | lessons.
- session.show | find | handoff.show | briefing.show and memory.find | decision.find | pattern.find | learning.find now declare the params their handlers read, so MCP tool schemas are real and cleo-rpc accepts them (memory.find declared only agent, which would have refused every query).
