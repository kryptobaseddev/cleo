---
id: doc-query-name
tasks: [T16075]
kind: fix
summary: "Find a current project document by typing the words of its slug in Docs and memory searches."
---

A search for “Project Work Index” now checks the current project-work-index
document before ranking unrelated mentions. A superseded name leads to its
replacement. A single direct Docs result skips the scan of other document bodies.
