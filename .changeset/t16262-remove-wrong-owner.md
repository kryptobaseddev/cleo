---
id: t16262-remove-wrong-owner
tasks: [T16262]
kind: fix
summary: "docs remove with an owner that does not hold the document now fails and names the owners that do"
---

`cleo docs remove <document> --from <owner>` answered success and wrote an audit entry when
the document was not attached to that owner. It now answers `E_NOT_FOUND`, names the owners
the document is attached to, and removes and audits nothing. A document that no owner holds
is no longer deleted by naming one. Repeating a removal for an owner already removed gets the
same answer, and still finishes graph links a failed step had left.
