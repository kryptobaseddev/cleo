---
id: t16705-returned-text
tasks: [T16705]
kind: fix
summary: Find and name a document by its current text after it returned to an earlier one
---

When a document went from text A to B and back to A, `cleo docs fetch` returned A with the id of B, and search showed the text of B under the document's name. The name, owners and links now go back to A, and B is listed as an earlier version. Documents already in this state are repaired by `cleo upgrade` or by `cleo docs doctor --only returned-text --apply`. No version is removed.
