---
id: t16479-restore-damaged-store
tasks: [T16479]
kind: fix
summary: "restore backup works on a store too damaged to be probed: the operating system says whether another process holds it, and the dry run says when the real run would be refused"
---

`cleo restore backup` refused a live store with damaged pages or a damaged
header, because SQLite could not say whether another process used it, and
advised a `--force` flag that the command does not have.

- When SQLite cannot read the live store, the restore asks the operating system
  who has the file open, without reading the store. If nobody does, it goes
  ahead; the damaged file is kept and named as before.
- A store that another process holds is refused, damaged or sound, also when the
  holder has no SQLite lock. `cleo backup recover --force` no longer overrides a
  holder that was found.
- If nothing can tell who holds a damaged store, the refusal names
  `cleo backup recover tasks --no-delta --from-snapshot <file> --force`, which exists.
- The dry run reports what would stop the real run in `blocked` (`reason`,
  `fix`) and in its message, and still writes nothing to the store.
