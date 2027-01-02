---
id: t16798-lost-files
tasks: [T16798]
kind: feat
summary: A snapshot also names the other files it would lose, and a pull brings lost files back
---

Besides the files of documents, `cleo cloud push` now compares the names of all other files of a snapshot with the last snapshot of this computer, before it uploads anything. Files that git tracks and files that always stay on this computer are left out.

- A sudden large loss stops the snapshot: a whole folder of at least 10 files, or at least 10 files that are more than a fifth of all. The message names the files and the pull that brings them back. On a project that syncs, changes still sync.
- Other missing files are a warning that `cleo cloud status` shows until they are back or `cleo cloud push --confirm-missing` says that they were removed on purpose. That never covers a file a document still refers to. `cleo cloud status` also shows that a snapshot was refused, and why.
- Both checks need the list of files in the last snapshot. A computer without that list reads it from that snapshot. When that fails, the push stops and asks to run it again, or to upgrade CLEO when a newer one made that snapshot. Only when that snapshot is gone for good, the push goes on although a document file may be missing, says that it could not compare, and keeps naming the documents without bytes.
- A first snapshot for sync that was saved and not uploaded is compared before its upload, also when an older CLEO saved it. When it lacks a document, the message says how to cut a new one.
- On a project that syncs, `cleo cloud pull` brings missing files back from the snapshot this computer already has, and replaces a document file with wrong bytes; the damaged copy stays in `.cleo/backups/damaged-files`, which no snapshot carries. It also takes the files that changed in the snapshot and not here, and says first which ones it replaces. It keeps a file that only this computer edited. When the snapshot changed the same file, too, the pull refuses and replaces nothing.
- `cleo cloud verify --deep` reports a snapshot that Cleo Nexus lost as missing; it stopped with an error before.
