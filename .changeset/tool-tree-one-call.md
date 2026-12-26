---
id: tool-tree-one-call
tasks: [T14857]
kind: feat
summary: "cleo ops --tree and the admin.tool-tree MCP tool (cleo_admin_tool_tree) return every CLI command, operation, MCP tool name and the gaps between them in one call"
---

Agents looked up --help 747 times in a week of Mac mini transcripts. One call now returns the map.

- New operation admin.tool-tree (query, tier 0, mcpExposed, served over the hosted cleo-rpc
  allowlist). CLEO_RPC_REMOTE_OPERATIONS goes from 51 to 52, stdio tools/list from 52 to 53.
- cleo ops --tree [--detail names|index|full] [--domain d] [--command c] [--mcp-only]; the default
  is full detail (descriptions, args, tiers, params, links); names is an opt-in ~70 KB map.
  An unknown filter errors with retryable:false and a closest-match suggestion.
- The command manifest records, per command, the registry operations it dispatches to
  (dispatches), so the tree links commands to operations and MCP tool names.
- gaps lists commands with no operation, operations with no command, operations off MCP by domain
  and registry entries defined twice (query tasks.tree is).
- Gateway SDK regenerated (gen:sdk). Guide: docs/guide/cleo-tool-tree.md.

