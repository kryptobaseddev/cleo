---
id: t16212-resume-pr-evidence
tasks: [T16212]
kind: fix
summary: When a lead resumes a large PR queue, the CLI and MCP now offer the same paged read for remaining saved and live revisions and unanswered review findings. Each page keeps the exact revisions, tasks and criteria. If the underlying evidence changes, the reader must refresh before continuing.
---
