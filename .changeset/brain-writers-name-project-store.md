---
id: brain-writers-name-project-store
tasks: [T14748]
kind: fix
summary: "the deriver batch and memory usage tracking write the store of the project they run for, and a project with no store fails by name instead of reporting nothing to do"
---

`runDeriverBatch(projectRoot)` and `trackMemoryUsage(projectRoot, …)` looked
their brain store up without naming the project. With two or more projects
open, as in the sentient daemon, that lookup returns nothing, so the deriver
queue was never worked and usage rows were dropped.

- Both now open the store of the project root they were given.
- A project with no `cleo.db` fails with `E_BRAIN_STORE_MISSING` naming the
  project instead of creating an empty store and returning zero counts. Brain
  maintenance (`cleo brain maintenance`) and consolidation check for the store
  once, before any step runs, so no step can create it first. The sentient tick
  checks before its task picker opens the store and emits
  `W_DERIVER_BATCH_FAILED` (also logged). The dream trigger and
  `cleo memory dream --status` report it as their skip reason and `lastError`,
  and sleep consolidation carries it as `dreamerUpgradeError`.
- `cleo maintain` checks each registered project for its store before taking
  the lock or opening it, records a project without one as failed with
  `E_BRAIN_STORE_MISSING`, and moves on to the next project. Every sentient
  tick refuses a project with no store instead of letting its task picker
  create an empty one. `cleo brain maintenance` and `cleo memory consolidate`
  keep the refusal's exit code, code name and fix.
- A project with no `cleo.db` passes only when opening it would migrate its
  legacy store files (`tasks.db`, `brain.db`, `conduit.db`), by the same gate
  exodus-on-open uses (`assessLegacyMigrationGate`). Legacy files with no
  copyable rows are refused like no store. A completion marker beside legacy
  rows is refused with the `cleo doctor superseded-store --reconcile` remedy.
- The refusal names the fix: `cleo restore backup --id <id>` or `cleo init` in
  that project, or unregister a moved or removed project.
