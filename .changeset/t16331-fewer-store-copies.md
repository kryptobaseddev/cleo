---
id: t16331-fewer-store-copies
tasks: [T16331]
kind: fix
summary: Automatic store copies are at least an hour apart
---

Every session end made a full copy of the project store, which on a multi-gigabyte store wrote tens of gigabytes an hour. A session end or an after-write copy is now skipped while a sound copy of the same store younger than an hour exists (`backup.autoMinAgeMinutes`, `0` turns it off); the session-end log names that copy and its age. Copies before a repair, migration or upgrade, and by hand, are always made. Retention keeps the last three copies, then one per day for seven days, and removes nothing unless the content of the new copy passes a check. `cleo doctor` shows the number and size of the automatic copies.
