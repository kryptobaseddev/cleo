---
id: docs-read-identities
tasks: [T14288]
kind: fix
summary: "Expose immutable document, version and parent IDs on Docs reads"
---

For versioned documents, fetch and view include `metadata.docUid`,
`metadata.versionUid` and `metadata.parentVersionUid`. The first version has
a null parent. The existing `headVersionUid` remains the edit base for the
returned bytes. The versions list carries the same IDs on each history row.
Legacy entries without a recorded revision omit the unavailable IDs.

Use `sha256` to compare bytes and `versionUid` to identify a revision.
The `attachmentId` field on versions rows is a deprecated alias for the
content hash and remains for one compatibility release.
