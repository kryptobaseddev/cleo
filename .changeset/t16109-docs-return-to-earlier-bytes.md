---
id: t16109-docs-return-to-earlier-bytes
tasks: [T16109, T16754]
kind: fix
summary: "docs update keeps the change when a document goes back to earlier bytes a second time"
---

`docs update` compared the new text with the document's own row in the registry, which can
still hold another text than the current version. An update back to a document's first text
was then answered with "unchanged" and dropped, after the document had taken the text of
another one (T16754). It now compares with the current version, so the update is stored as a
new version. Sending the current text again writes no version.

The same comparison dropped v2 in a document that went from v1 to v2, back to v1 and to v2
again. Since v2026.12.32 that happens only in a store that an older release left so.
