# The CLEO tool tree: one call for every command, operation and MCP tool

Agents used to learn CLEO one --help at a time. The tool tree returns the whole surface as one JSON
document (schema cleo.tool-tree/v1), so an agent can plan from the map instead of probing.

## Entry points

| You have | Call |
|---|---|
| a shell | cleo ops --tree |
| an MCP client (hosted or stdio) | the tool cleo_admin_tool_tree (operation admin.tool-tree) |
| one operation, in depth | cleo schema <domain.operation> --include-examples |
| one command, for a human | cleo <command> --help |

## Detail levels and slices

The default is full detail, so one call answers "what does this take and where does it go".
The whole full tree is large (about 880 KB): slice it, or ask for names when you only need the map.

| detail | adds | size |
|---|---|---|
| names (opt-in minimal) | CLI paths with child names, operation keys, MCP tool names | about 70 KB |
| index | one-line descriptions for top-level commands and operations, CLI links, remote flag | about 150 KB |
| full (default) | descriptions, tiers, CLI links, every arg, usage line, operation params and worked examples | about 880 KB |

Slice with --domain <domain>, --command <name> (a top-level command and the operations it
dispatches to) or --mcp-only (drops the CLI tree). A full tree of one command is a few KB:

    cleo ops --tree --command review

An unknown --domain or --command is an E_NOT_FOUND error with retryable:false and the closest
match in details.suggestion, never a silent empty tree.

## What the document contains

- cli: a flat list sorted by path ("review", "review verdict", ...). Each node names its child
  commands, so the hierarchy survives the flattening. index and full add the operations a top-level
  command dispatches to (found by scanning its source for literal dispatch calls: static and best
  effort, top-level commands only).
- operations: one row per registry operation, identified by gateway plus key (a query and a mutate
  operation can share one key). mcpTool is present only when the operation is exposed over MCP,
  mcpRemote says the hosted cleo-rpc allowlist serves it too.
- gaps: top-level commands with no linked operation, operations with no linked command, operation
  counts per domain on and off MCP, MCP tools the hosted allowlist does not serve, and registry
  entries defined twice.
- next: the follow-up calls, cheapest first.

The builder is packages/cleo/src/cli/lib/tool-tree.ts. The CLI-to-operation links come from
packages/cleo/scripts/generate-command-manifest.mjs (pnpm --filter @cleocode/cleo run gen:manifest);
the build runs it with --check, so a stale link table fails the build. tool-tree.test.ts fails when
a command, operation or MCP tool is missing from the tree.

