---
id: docs-task-pack
tasks: [T16345]
kind: feat
summary: Hand off a task's current Markdown and HTML as a private, searchable Zstandard file for offline agents.
---

Use `cleo docs llm-output --for T123 --mode pack --out notes.zst` to create a new file.
With `--in notes.zst`, list the archive, pass `--slug guide` to retrieve one verified body
or use `--query "orchard"` for exact case-sensitive text search. Keep the file private.
Compression provides no encryption. Existing project storage stays unchanged.
