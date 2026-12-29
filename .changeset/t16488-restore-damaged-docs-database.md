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
- Their files are copied raw, with the WAL, before SQLite opens them. A damaged
  database stays kept as these files, next to the `pre-restore-*` backup, and the
  answer names them in `damaged`. If a copy fails, nothing is replaced.
