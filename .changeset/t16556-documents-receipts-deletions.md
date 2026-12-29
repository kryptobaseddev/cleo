---
id: t16556-documents-receipts-deletions
tasks: [T16556]
kind: chore
summary: "The AKB memory pilot is tested on document bytes and versions, receipts, deleted rows and memories replaced without an end date"
---

Off by default, and no command reaches it. The plan now names sync as the owner of
the records of deleted rows, which stay in SQLite. A memory that was replaced without an
end date is carried, leads to its replacement and is never shown as current; its end stays
unknown. An export of an earlier version counts as made by older rules.
