---
id: t16333-sync-off-on-purpose
tasks: [T16333]
kind: fix
summary: A store whose sync was turned off on purpose is no longer told to turn it on
---

`cleo sync disable` now records who turned sync off, when, and why (new option
`--reason`). `cleo cloud status`, `cleo cloud verify` and
`cleo doctor sync-journal` show that record. While sync is off on purpose,
`cleo cloud verify`, `cleo cloud sync`, `cleo cloud pull` and `cleo cloud vault`
no longer advise `cleo sync enable push`. When received changes or conflicts
wait, the advice first names the commands that only look, including the dry run
`cleo cloud conflicts retry`.
