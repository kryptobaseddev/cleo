---
id: sync-journal-global-scope
tasks: [T15146]
kind: fix
summary: "cleo doctor sync-journal and cleo doctor sync-triggers take --scope global, and a global sync refusal names that command"
---

`cleo sync enable push --scope global` refused with "suspect tables
(nexus_audit_log): run `cleo doctor sync-journal --repair` first", but that
command only repaired the project store and failed outside a project, so the
global stream could never start.

- `cleo doctor sync-journal` and `cleo doctor sync-triggers` take
  `--scope project|global` (default `project`). With `--scope global` they
  plan or repair the global store and need no project.
- Refusals for the global store (suspect tables, quarantined captures, capture
  trigger drift, unsound owned triggers, a push with no or a pending genesis
  cut, and the journal join) name the command with `--scope global`.
- "run the identity fill first", which named no command, now says the fill
  runs when the store opens and names a command that opens it; a stale
  identity recipe names `cleo doctor row-identity --refill`.
