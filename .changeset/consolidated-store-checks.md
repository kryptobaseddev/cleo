---
id: consolidated-store-checks
tasks: [T16938]
kind: fix
summary: Check the current project database in setup and registered-project diagnostics
---

Setup keeps the brain-db result key. Both checks now require a readable
cleo.db file and leave missing stores untouched.
