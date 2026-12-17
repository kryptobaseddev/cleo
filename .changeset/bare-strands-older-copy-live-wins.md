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

- A bare or legacy task whose live row of the same id has the same title, and a
  creation time at or after the live one, is the same task (a copy is never older
  than its original): live wins, nothing is copied, and the sync check no longer
  counts it as shadowed (`taskIdCollisionsSql`). A reused id with a shared title
  and an older legacy creation time stays a conflict.
- Mutable state a live task owns (labels, dependencies, criteria, lifecycle
  pipelines, …), whether or not a bare tasks row exists for it, is never copied
  back over live, and neither is any row hanging off such a row by a foreign key
  (a pipeline's stages, a criterion's evidence bindings). They are listed as
  `older-copy-skipped`. Its append-only history (commits, work history, release
  changes, PR links, audit and token rows) is copied. A pipeline-manifest row is
  state, since live updates and deletes it by id. A foreign-key parent counts
  when only the live store holds it. A same-title row whose creation
  time does not parse stays undecided: reported, never copied.
- In bare-strands mode, a bare task whose id a DIFFERENT live task holds (another
  title and creation time) is a true conflict: it and every row referring to it
  are listed as `id-conflict` for the owner and never renumbered. Only a task an
  earlier run already recovered is renumbered to that recovery. A bare table
  holding an unresolved conflict is not recorded as carried, so the sync refusal
  stands until the owner settles it.
- History rows absent from live (`release_commits`, `release_changes`, …) are
  still copied with verification, a snapshot and a receipt `--rollback` undoes.
