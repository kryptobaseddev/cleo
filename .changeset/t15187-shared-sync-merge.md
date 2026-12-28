---
id: t15187-shared-sync-merge
tasks: [T15187]
kind: feat
summary: "@cleocode/core/sync/merge exports the sync merge rules, op decoding and row digest text without the store, so Cleo Nexus can fold ops exactly like a device"
---

Cleo Nexus must merge readable sync ops the way a device does. The new subpath
`@cleocode/core/sync/merge` re-exports the code the device itself runs, so the
two cannot drift.

- It loads no store, Drizzle or `node:` module. A test walks its imports.
- Row digests come as canonical text and the caller hashes them. The vault
  manifest now builds its digests from the same functions, with the same result.
- Golden cases cover insert, update and delete ops and every typed merge rule.
  Cleo Nexus runs the same file.
