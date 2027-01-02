---
id: t16488-restore-damaged-docs-database
tasks: [T16488]
kind: fix
summary: "restore backup no longer calls a damaged live docs database one that another process has open, and keeps its files byte for byte first"
---

A backup that carries docs bytes also replaces `blobs/manifest.db` and
`attachments/index.db`. When the live one was only damaged, the restore of the
whole store was refused as "another process has it open".

- The docs databases are asked about as the store is: the operating system first,
  then SQLite's own locks when a copy of the file can take them. A process that
  holds one is still refused, and now named with its program and pid. The dry run
  says the same.
- Their files are copied raw, with the WAL, and SQLite opens only copies of these,
  because opening folds the WAL in. The raw copies of a damaged database stay beside the
  `pre-restore-*` backup, also when SQLite could still copy it, and the answer
  names them in `damaged`. If a copy fails, nothing is replaced.
- A docs database whose WAL holds commits that SQLite drops without an error (an
  emptied file, a broken WAL header or checksum) counts as damaged too.
- A docs database that was written to after it was copied is not replaced. Before
  the store is swapped this stops the restore; after it the restore is partial and
  names the database. Such a row used to be in no kept file.
- A read-only store or docs database is restored and undone too. A read-only docs
  database used to be called one that another process has open.
- A live docs byte file that cannot be read stops the restore, and the dry run
  says so. It used to be replaced without a copy. The message says how to move the
  file away and what is lost then.
- When the restore fails after these copies were made, the raw ones stay, and the
  error names them.
