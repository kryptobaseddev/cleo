---
id: memory-supersede-safe
tasks: [T15658]
kind: fix
summary: "Decision supersede is safe in both stores, and lessons can be replaced or retired"
---

A proposed decision stored with `--supersedes` retired an accepted owner decision
at once. It is now held: both decisions stay visible, and the older one is
retired when the same decision is stored again with
`--confirmation-state accepted` (`heldSupersedeId` in the result names it).

- A decision that names itself is refused with `E_SELF_SUPERSEDE`.
- A missing target is refused with `E_NOT_FOUND` instead of a raw SQL error, and
  a target that was already replaced with `E_DECISION_RETIRED`, naming the
  current decision. A refused call stores nothing.
- `--superseded-by` was accepted and dropped. It is now applied or refused.
- `--supersedes` and `--superseded-by` work with `--scope global`.
- New: `cleo memory lesson-replace <id> "<why>" --title "<rule>"` and
  `cleo memory lesson-retire <id> --reason "..."`. A retired lesson is kept as
  history and no longer served by `cleo resume`, `cleo briefing` or
  `cleo memory lessons`.
