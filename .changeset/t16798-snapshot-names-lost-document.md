---
id: t16798-snapshot-names-lost-document
tasks: [T16798]
kind: fix
summary: A cloud snapshot now stops, and names the document, when a document file your project still uses is missing
prs: [4153]
---

It compares the files with the last snapshot this computer knows. A file that was lost since then, while a document still refers to it, would have been left out of the new snapshot without a word. The message names the file, the document and the snapshot that still has it. A document that was deleted on purpose does not stop the snapshot.
