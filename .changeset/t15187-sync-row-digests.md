---
id: t15187-sync-row-digests
tasks: [T15187]
kind: feat
summary: "@cleocode/core/sync/merge builds a row as readable sync sends it and gives the texts of its two digests and of a table checksum, with golden vectors to run"
---

A device and Cleo Nexus compare a project row by row before it moves to
readable sync, so both must build the same text.

- `syncRowOf` turns a merge state into the row that travels. Its clock is the
  newest field clock, never the one the store keeps for the row.
- `syncRowValuesText`, `syncRowMergeText` and `checksumText` give the texts;
  the caller hashes them.
- The golden cases ship as `@cleocode/core/sync/merge/vectors.json`.

Nothing calls these functions in sync yet; what sync sends and stores is unchanged.
