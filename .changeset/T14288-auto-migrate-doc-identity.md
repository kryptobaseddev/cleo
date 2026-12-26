---
id: T14288-auto-migrate-doc-identity
tasks: [T14288]
kind: fix
summary: "Doc slugs resolve only through the doc identity: an older store migrates its doc identities on its own the first time a slug meets an unmigrated doc, and the docs_attachments.slug fallback is gone (D11279)"
---

`resolveDocRef` no longer resolves a slug through a registry row with no identity. When it meets one, it runs the existing legacy-doc migration (backup, verified deltas, ledger receipts; a no-op run writes nothing) through `ensureDocIdentities`, gives a migrated doc whose head is missing its root version, and gives a doc whose bytes are not on this device its identity with no head, then resolves again. No store is refused for being unmigrated. `cleo docs doctor --apply` runs the same step first. A slugged `put` and a slug rename now record the doc's identity and head at write time.
