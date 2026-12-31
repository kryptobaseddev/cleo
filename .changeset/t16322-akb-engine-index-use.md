---
id: t16322-akb-engine-index-use
tasks: [T16322]
kind: chore
summary: "The AKB memory pilot runs on a newer AKB engine, and its comparison counts the saved search index as AKB reports it"
---

Off by default, and no command reaches it. AKB checks the history of a file in pages now.
The file format and the schema are the same. A search index that an export saved with
an earlier version no longer fits, so AKB searches without it until the next export makes
a new one. The comparison counts an index that was used, bypassed or rejected, and one
whose file is missing.
