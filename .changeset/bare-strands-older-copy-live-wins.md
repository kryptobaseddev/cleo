---
id: bare-strands-older-copy-live-wins
tasks: [T15013]
kind: fix
summary: "a bare legacy task with the title of the live task of its id is an older copy: live wins, never a new task"
---

`cleo doctor superseded-store --reconcile --bare-strands` no longer recovers an
older copy of a live task as a new task. On 2026-12-17 it recovered all 117 bare
legacy tasks of the cleocode store under new ids, although each had the same id
and title as its live task (only `created_at` differed); the run was rolled back.

- A bare or legacy task whose live row of the same id has the same title is the
  same task: live wins, nothing is copied, and the sync check no longer counts it
  as shadowed (`taskIdCollisionsSql`).
- In bare-strands mode, a bare task whose id a DIFFERENT live task holds (another
  title and creation time) is a true conflict: it and every row referring to it
  are listed as `id-conflict` for the owner and never renumbered. Only a task an
  earlier run already recovered is renumbered to that recovery.
- History rows absent from live (`release_commits`, `release_changes`, …) are
  still copied with verification, a snapshot and a receipt `--rollback` undoes.
