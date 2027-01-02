---
id: t16866-one-limit-per-pass
tasks: [T16866]
kind: fix
summary: "An unattended memory consolidation ends at most 50 memories in all its steps together."
---

Until now each step had its own limit, and the prune sweep alone could end 500
memories in one pass. A pass from `cleo maintain` and an automatic dream now end
at most 50 together; the rest waits for the next pass. A consolidation or dream
that a person starts keeps the limits per step. Every ending step writes its
receipt to a file before the change, and `cleo memory supersede-rollback` takes
each of them back, also a fold of equal patterns. An automatic dream skips the model prune,
which leaves none yet.
