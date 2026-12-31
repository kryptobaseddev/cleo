---
id: t16409-remove-successor
tasks: [T16409]
kind: fix
summary: "docs remove of a document that replaced another works, and the replaced one stays superseded"
---

`cleo docs remove` of a document that had replaced another failed with `E_INTERNAL` and removed
nothing. It now removes the document. The replaced document stays superseded and never comes back
into force by itself: inside a chain it is then replaced by the next document, and at the end of a
chain `cleo docs fetch` names the removed one in `lineage.successorRemoved` and says with
`lineage.noCurrentDoc` that no document is current. Such a document is no longer offered as a
task's or decision's current document, and the briefing marks it. When either document has no
version history, the removal still works, but the name cannot be kept: the reply then carries the
warning `W_DOC_SUCCESSOR_UNNAMED`. Removing the replaced document itself failed the same way and
now works too; its successor stays in force.

The janitor no longer archives a superseded document whose file is missing, which could have made it
look current again; it reports the document and leaves it superseded.
