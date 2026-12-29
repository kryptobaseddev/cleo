---
id: docs-bounded-ingest
tasks: [T15963]
kind: fix
summary: "Bound duplicate detection and record large Docs uploads as whole-file revisions"
---

Local Docs uploads support files up to 256 MiB. Larger files return E_DOC_TOO_LARGE before storage. Exact duplicate checks include binary files and large Pages. Text comparison and editable sections on creation are limited to 1 MiB. Larger uploads keep their original bytes and revision identity. This does not increase the separate cloud transfer limit.
