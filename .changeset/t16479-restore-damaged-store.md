---
id: t16479-restore-damaged-store
tasks: [T16479]
kind: fix
summary: "restore backup works on a store too damaged to be probed, keeps cleo.db with its WAL byte for byte first, and the dry run says when the real run would be refused"
---

`cleo restore backup` refused a live store with damaged pages or a damaged
header, because SQLite could not say whether another process used it, and
advised a `--force` flag that the command did not have. On a store it could
open, that probe folded the WAL into the live file, even when it then refused.

- The restore asks the operating system who has the store open and never opens
  the live files with SQLite. A refusal leaves `cleo.db`, `-wal` and `-shm` as
  they were, and names the program and pid that hold the store.
- The replaced store is kept byte for byte with its WAL, flushed to disk, before
  anything is replaced. If that copy fails, nothing is replaced. `--id` of the
  kept backup folds the WAL into a private copy. A holder or a change that
  appears after the keep refuses too, and the refusal names the kept files.
- Without root, processes of other users are not visible. When other users could
  open the store (for example mode 0644 below folders that everyone may pass),
  the restore refuses and says why. The new `--force` of `cleo restore backup`
  vouches that nothing has the store open; a holder that is seen is refused all
  the same, also with `cleo backup recover --force`.
- The dry run reports what would stop the real run in `blocked` (`reason`,
  `fix`) and in its message, and still writes nothing to the store.
