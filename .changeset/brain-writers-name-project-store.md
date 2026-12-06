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
  maintenance records it in `deriver.error`, the sentient tick emits
  `W_DERIVER_BATCH_FAILED`, and the dream trigger and `cleo memory dream
  --status` report it as their skip reason and `lastError`.
