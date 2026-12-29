---
id: docs-versioned-export
tasks: [T14224, T14290]
kind: fix
summary: "Honor positional Docs references and verify generated Markdown against its owned revision"
---

- File publication with a slug selects the owned head and writes a generated header followed by the original bytes. An attachment ID or digest still requests exact bytes.
- An unchanged export preserves the file. Status checks both header and body. Reverse import refuses generated files.
- Docs doctor can preview superseded publication rows alongside the generated export.
