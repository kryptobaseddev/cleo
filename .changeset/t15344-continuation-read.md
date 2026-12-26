---
id: t15344-continuation-read
tasks: [T15344, T15346]
kind: fix
summary: Read the full note behind a project continuation preview through the CLI or local MCP. Its position survives later appends. Compare the returned total with the preview to detect new entries. MCP note pages now omit the rest of the history even without CLI middleware.
---
