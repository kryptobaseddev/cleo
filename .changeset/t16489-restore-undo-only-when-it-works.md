---
id: t16489-restore-undo-only-when-it-works
tasks: [T16489]
kind: fix
summary: "restore backup offers undo only when the replaced store verifies; otherwise it says where the damaged files are kept and what can be done with them"
---

After a damaged store was replaced, the answer offered `cleo restore backup --id
pre-restore-…` as undo, and that command refused the damaged copy.

- The kept store is verified on a private copy before `undo` is offered.
- This costs one more check on a copy, so time and scratch space on a large store.
- When it could not be verified for another reason, for example a full disk,
  `undoNote` gives that reason and how to undo later. It is not called damaged.
- When it is found damaged, `undo` is `null`, and `damaged` lists the kept files,
  says why they are refused, how to save what is left in them with `sqlite3`, and
  how to place the result.
