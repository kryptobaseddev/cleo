---
id: t16180-sync-catalog
tasks: [T16180]
kind: feat
summary: "@cleocode/core/sync/merge exports the facts of every synced table (columns, identity, references, unique keys), so Cleo Nexus can check a push without a store"
---

A server that accepts or refuses a push must know each synced table's schema.
`SYNC_CATALOG` lists it per scope and table, and `syncCatalogTable` looks one up.

- The file is generated from the registries and the migrated schema. A test
  fails when it is stale and names the command that updates it.
- The generator stops and names any synced table or unique key it has no answer
  for.
- Tables of credentials are listed by name only.
