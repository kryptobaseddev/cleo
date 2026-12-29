---
id: t16409-remove-successor
tasks: [T16409]
kind: fix
summary: "docs remove of a document that replaced another works, and the replaced one stays superseded"
---

`cleo docs remove` of a document that had replaced another failed with `E_INTERNAL` and removed
nothing. It now removes the document. The replaced document stays superseded and never comes back
into force by itself: inside a chain it is then replaced by the next document, and at the end of a
chain `cleo docs fetch` names the removed one in `lineage.successorRemoved`. Such a document is no
longer offered as a task's or decision's current document, and the briefing marks it. When either
document has no version history yet, the removal is refused with `E_DOC_LINEAGE_UNRECORDED` and
names `cleo docs migrate` as the way forward, or, when that cannot help because the content is gone,
naming another replacement or removing the replaced document first; nothing changes. Removing the replaced document itself
failed the same way and now works too; its successor stays in force.
