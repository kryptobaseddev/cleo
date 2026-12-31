---
id: t16489-restore-undo-only-when-it-works
tasks: [T16489]
kind: fix
summary: "restore backup offers undo only when the replaced store verifies; otherwise it says where the damaged files are kept and what can be done with them"
---

After a damaged store was replaced, the answer offered `cleo restore backup --id
pre-restore-…` as undo, and that command refused the damaged copy.

- The kept store is verified on a private copy before `undo` is offered.
- The checks of this restore cost time and scratch space: a store of 0.5 GB with
  docs databases took about 6 s instead of 3.7 s, with 18 large file copies, one
  after the other, instead of 7.
- When SQLite cannot read all commits in the WAL of the replaced store, `undo` is
  offered, and `damaged` says that it leaves them out. That restore is then partial.
- When it could not be verified for another reason, for example a full disk,
  `undoNote` gives that reason and how to undo later. It is not called damaged.
- When it is found damaged, `undo` is `null`, and `damaged` lists the kept files,
  says why they are refused, for which of them `sqlite3 .recover` helps, how to
  see whether it saved anything, and how to place the result.
