---
id: bounded-restore-scrub-reads
tasks: [T15132]
kind: fix
summary: "a cloud restore of a large store no longer runs out of heap while scrubbing machine state or relocating paths"
---

A restore read every row of each scrubbed table whole, unrelated narrative and
JSON payloads included, in one `all()`; the pre-placement path relocation did
the same for every text value that mentions the old root. A large store
exhausted the V8 heap in `StatementSync::All` before anything was placed.

- The staged machine-state scrub reads only the rowid, the stable key and the
  local columns, in completed keyset pages (negative and 64-bit rowids
  included), and updates each page by rowid after it is read.
- This machine's rows are read for their key, merged and credential columns
  only, except a portable-secret table, which is still kept or inserted whole.
- Relocation pages the rows it may rewrite, and reads only the report example
  of a column it never rewrites.
