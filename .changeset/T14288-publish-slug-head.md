---
id: T14288-publish-slug-head
tasks: [T14288]
kind: fix
summary: "cleo docs publish <slug> publishes the doc's head through its identity, never an owner blob that only carries the slug as its name"
---

A slug, live or an old alias, now resolves through the doc's conduit identity to its head before any manifest lookup. The manifest keeps the last write per (owner, name), so an entry named after the slug could hold an older version's bytes, and publish wrote those. The bytes are read by the head's content address.
