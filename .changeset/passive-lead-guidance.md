---
id: passive-lead-guidance
tasks: [T15595]
kind: fix
summary: "Guide returning leads to the project board without a session ID."
---

CLI help and the MCP tool description now show how to check the incumbent,
holds and review queue on the first read. If a structured handoff is missing,
the passive board keeps the refusal and points readers to the saved notes.
It no longer suggests writing a replacement checkpoint.
Compact lead reads preserve ordinary notes and share exact copies of a
validated checkpoint through the existing noteParts representation.
The refusal names the verified live lead when space permits. Returning
agents can see who retains the role even when their summaries are short.
