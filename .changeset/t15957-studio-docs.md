---
id: t15957-studio-docs
tasks: [T15957]
kind: feat
summary: Browse and edit project Docs and interactive Pages in Studio, search across registered projects, and follow links to memory and explicitly connected public AKB entries.
---

Open /docs in local Studio. Add a page using a -page slug, a cleo-html fence or a stored HTML document. Scripts require an explicit Run page action. A <CleoQuery q="release" /> block reads current project data. The optional CLEO_STUDIO_AKB environment variable maps portable project IDs to server-selected SQLite readers, e.g. {"project-id":{"path":"/absolute/knowledge.db","space":"project:example","subject":"local-reader"}}. Only public records in the bound space are visible.
