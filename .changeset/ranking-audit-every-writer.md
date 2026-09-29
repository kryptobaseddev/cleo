---
id: ranking-audit-every-writer
tasks: [T12706]
kind: fix
summary: "ranking_changed audit rows now come from every writer that changes an existing task's priority/severity/kind/depends (imports, snapshot import, dependency add, workgraph scaffold, split-brain import, exodus reconcile); history revert checks for later changes inside its write transaction"
---
Follow-up to D11161 (T12693).

- **Bulk writers audit.** Each of these writes one `ranking_changed` row per
  existing task whose ranking inputs it changes:
  - snapshot import (`snapshot-import`);
  - file import with `--on-duplicate overwrite`, and task import with
    `overwrite` (`import`);
  - package import (`import-package`);
  - the `phases/deps` dependency add (`add-relation`);
  - workgraph scaffold apply (`workgraph-scaffold`);
  - split-brain import (`split-brain-import`);
  - exodus superseded-store reconcile (`exodus-reconcile`).

  Accessor writers go through the new `upsertTasksAudited`, one transaction
  per batch. Raw-handle writers read ranking snapshots before and after with
  `store/ranking-audit-sql.ts`.
- **Exodus exception.** Exodus reconcile writes its rows after the verified
  copy, while it still holds the lock, because the copy spans several
  transactions.
- **Documented exemptions.** Saga auto-close changes status only. Twin
  collapse touches no task rows. Cloud pull applies no task rows yet. The
  store primitives (`addDependency`, `removeDependency`, `removeSingleTask`)
  are left to their domain callers, which audit. The full list is in
  `tasks/ranking-audit.ts`.
- **`cleo history revert` race fixed.** Revert re-checks, inside the update's
  write transaction, that no field changed after the entry. A write that lands
  between the early check and the write can no longer be silently overwritten.
- **Docs.** Attribution (`CLEO_AGENT_ID`, session) is self-reported
  provenance, not a trust boundary.
