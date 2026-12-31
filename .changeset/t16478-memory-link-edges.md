---
id: t16478-memory-link-edges
tasks: [T16478]
kind: fix
summary: 'cleo memory trace and related show the links that cleo memory link stores'
---

`cleo memory link` reported success, but no graph reader showed the link: it stored a row that nothing turned into a graph edge. A link and its edge are now stored together, by every command that links memory to a task. Removing the link removes that edge, unless another writer also recorded it.

- **Older links:** `trace` and `related` show links stored by an older release from their own rows, without writing anything. `memory context` and neighbours show stored edges only.
- **Removed links:** when an older release on another computer removes a link, its edge stays in the store, but the graph readers no longer show it.
- **Refusal:** `cleo memory link` to an entry that is missing, withdrawn or in another project now fails with `E_NOT_FOUND` (exit code 4) and stores nothing; the message names the entry that replaced a withdrawn one. Before, it reported success.
- **Sync:** when two computers gave two decisions one number, the links of the decision that gets a new number now go with it. Links that an earlier release left on the old number are put right at the next sync of the computer that wrote them; until then `trace` and `related` do not show them.

The unused `materializeXfkEdges` is removed.
