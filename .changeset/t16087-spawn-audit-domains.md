---
id: t16087-spawn-audit-domains
tasks: [T16087]
kind: fix
summary: "audit rows about a spawned session carry the domain session"
---

- The records of a lease a spawn granted, of a worker session it took back and
  of a spawn without a worktree now have the domain `session`, so they are
  `portable-personal`. Rows written before keep no domain.
