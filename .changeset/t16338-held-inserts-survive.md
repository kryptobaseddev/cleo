---
id: t16338-held-inserts-survive
tasks: [T16338]
kind: fix
summary: "a task that sync holds back stays on record when the store gets a new replica id, and is put back with its local links when it arrives"
---

- An insert that was sent under an earlier replica id of the store stays held,
  with its reason, until the stream decides it. When it lands, the row gets back
  what only this device had, and nothing marks it held any more.
- `cleo doctor sync-journal` reports `staleHolds`: rows an older CLEO left marked
  held after it deleted the record. `--repair` compares the rows that are here,
  and holds an insert that never landed again, so `cleo show` names it with its
  values. A missing row with neither a delete nor an insert on record stays
  marked and is listed in `unexplainedHolds`; no delete of it is sent.
- `cleo show` of such a held insert says that this store does not send it again.
