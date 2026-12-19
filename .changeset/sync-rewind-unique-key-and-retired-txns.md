---
id: sync-rewind-unique-key-and-retired-txns
tasks: [T15148]
kind: fix
summary: "cloud sync no longer fails with 'UNIQUE constraint failed: docs_attachments.slug' when it rebases a doc slug that moved"
---

A sync's scoped rebase rewound a local update that freed a doc slug without
the later local insert that took it, so the rewind claimed the slug back while
the insert still held it, and the whole apply failed.

- A rewind now follows the UNIQUE key an update or delete frees as well as the
  key it writes, so the op that took the key is rewound first.
- A rebind left the old replica's pushed, unsequenced transactions as local
  work that every rebase rewound from under inherited history. The apply now
  inherits them, which also heals a store that rebound before this release.
  A later rebind reconcile re-emits only inherited transactions no pushed
  segment carries, so those already on the stream are never re-stamped.
- Listing unsequenced local transactions reads every undo position in one
  query instead of one table scan per transaction.
