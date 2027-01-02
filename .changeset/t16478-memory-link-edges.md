---
id: t16478-memory-link-edges
tasks: [T16478]
kind: fix
summary: 'cleo memory trace, related and context show the links that cleo memory link stores'
---

`cleo memory link` reported success, but no graph reader showed the link: it stored a row that none of them read. `memory trace`, `related` and `context` now read these rows, also those that an older release or another computer wrote. Nothing new is stored, and `memory unlink` removes the link again.

- **Refusal:** `cleo memory link` to an entry that is missing, withdrawn or in another project now fails with `E_NOT_FOUND` (exit code 4) and stores nothing; the message names the entry that replaced a withdrawn one. Before, it reported success.
- **Not shown:** a link to a withdrawn entry, or to a missing entry or task.
- **Two decisions with one number:** when two computers gave one number to two decisions, one of them gets a new number at the next sync, but its links keep the old one. The three commands show a link to such a number only when its writer tells which decision it means, so some right links are hidden. `trace`, `related` and `context` say in `meta.warnings` how many at the asked node, and Studio's graph leaves the same links out.

`memory graph-neighbors`, `memory graph-show`, graph counts and exports still read stored edges only. The unused `materializeXfkEdges` is removed.
