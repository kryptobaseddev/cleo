---
id: t16109-docs-return-to-earlier-bytes
tasks: [T16109, T16754]
kind: fix
summary: "docs update keeps the change when a document goes back to earlier bytes a second time"
---

A document updated from v1 to v2, back to v1 and then to v2 again stayed on v1: the
update compared the new bytes with the document's row, which still held v2, and reported
that nothing changed. It now compares with the current version, so v2 becomes current as a
new version. Sending the current bytes again writes no version.

The same fault dropped an update back to a document's first text after the document had
taken the text of another one (T16754).
