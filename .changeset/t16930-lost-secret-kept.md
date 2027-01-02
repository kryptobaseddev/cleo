---
id: t16930-lost-secret-kept
tasks: [T16930]
kind: fix
summary: When two computers change the same stored key, the one that loses is kept and listed
---

The later change still stands on both computers. The other value is now kept sealed in the conflict log of the computer that synced last, or of both, and `cleo cloud conflicts --scope global` names the key there without showing a value. `cleo cloud conflicts resolve <id> --scope global --keep theirs` (or `mine`, on the computer that lost it) puts it back, and the next sync carries it to the other one. Changes made one after the other, and two equal ones, are no conflict.
