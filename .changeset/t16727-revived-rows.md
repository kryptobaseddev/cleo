---
id: t16727-revived-rows
tasks: [T16727]
kind: fix
summary: A cloud snapshot works again after cleo cloud conflicts retry
---

Rows that `cleo cloud conflicts retry` restored were missing from the cloud's count: an earlier snapshot had named them as not landed. `cleo cloud verify` then said "ahead", and the next snapshot was refused with "rows do not reconcile". The next snapshot now names them as landed after all, and a computer restored from it has them.

When another device pushed a snapshot first, a project with a change journal is now told to run `cleo cloud pull`, which brings that snapshot's files, and not `cleo cloud sync`.
