---
id: t16478-memory-link-edges
tasks: [T16478]
kind: fix
summary: `cleo memory trace` and `related` show the links `cleo memory link` stores
---

`cleo memory link` reported success, but no graph reader showed the link: it stored a row that nothing turned into a graph edge. A link and its edge are now stored together, by every command that links memory to a task. Removing the link removes that edge, unless another writer also recorded it. `trace` and `related` show links stored by an older release from their own rows, without writing anything. A link that another computer with an older release removed is no longer shown, although its edge is still stored. `cleo memory link` to an entry that is missing, withdrawn or in another project is now refused with `E_NOT_FOUND` (exit code 4) and stores nothing; the message names the entry that replaced a withdrawn one. Before, it reported success. The unused `materializeXfkEdges` is removed.
