---
id: T14288-review-fixes
tasks: [T14288, T15054]
kind: fix
summary: "Doc identity auto-migration runs once per change, heals identically on every device inside the harness, serves a doc read-only only when it fails, and publish never reads stale bytes by name"
---

- A changed document count triggers another migration check. After a failure a long-running process retries on the next lookup that needs migration after 30 seconds.
- Adopting a doc whose bytes are missing, and giving an identity with no version its root, both run inside the migration harness (backup, verified deltas, receipt).
- The root's version uid, time and head derive from the identity, the content and the row's birth time, so every device heals a doc to the same root.
- Migration checks allow writes to the capture and undo journals. All other sync tables remain covered by default.
- When the migration itself fails (for example, a blocked backups directory), a slug resolves to its registry row read-only with `W_DOC_NOT_MIGRATED` naming the failure, and update, supersede and rename refuse it with `E_DOC_NOT_MIGRATED`.
- `docs publish` refuses with `E_DOC_BYTES_MISSING` when the head's bytes are missing, instead of reading a blob by name.
