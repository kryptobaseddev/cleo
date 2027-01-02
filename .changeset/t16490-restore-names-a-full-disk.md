---
id: t16490-restore-names-a-full-disk
tasks: [T16490]
kind: fix
summary: "restore backup says when the disk does not take a copy, with the folder and the space needed, instead of asking to stop every process"
---

When the private copy for the check could not be written, for example on a full
disk, `cleo restore backup` answered that it cannot tell who uses the store and
advised to stop every process.

- A copy that the disk or the folder refuses is now `E_STORE_COPY_FAILED`, with
  the folder, the space needed and the error of the system. This covers the
  private copies, the copy of the backup, the raw copies of the replaced files and
  the pool of docs bytes. The dry run reports it in `blocked`.
- Nothing is replaced then. A live docs byte file that could not be written to
  the pool used to be left out of the kept backup without a word.
- When the swap fails, the live WAL goes back to its place. An error after the
  swap says that the store was already replaced and where the old one is kept.
- After a kill inside the swap, the next open or restore puts the live WAL back
  when the store was not replaced yet, and names the file. The recorded hashes of
  both decide. A WAL that fits neither store stays where it is, and the open is
  refused with what to do; the advice to remove a marker names such a WAL too.
  `cleo doctor` then reports `interrupted_restore` as an error and exits 2.
- A restore marker that a full disk leaves empty is removed, and one that a kill
  leaves empty is ignored after 10 seconds. It used to refuse every later open of
  the store.
