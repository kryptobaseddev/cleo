---
id: t16798-lost-files
tasks: [T16798]
kind: feat
summary: A snapshot no longer loses files without a word
---

Before `cleo cloud push` uploads a snapshot, it compares the names of its files with the last snapshot of this computer. Files that git tracks and files that always stay on this computer are left out.

- A sudden large loss stops the snapshot: a whole folder of at least 10 files, or at least 10 files that are more than a fifth of all. The message names the files and the pull that brings them back. On a project that syncs, changes still sync.
- Other missing files are a warning that `cleo cloud status` shows until they are back or `cleo cloud push --confirm-missing` says that they were removed on purpose. That never covers the bytes of a document the store still refers to. `cleo cloud status` also shows a snapshot that was refused for such bytes.
- A computer without a list of the last snapshot reads it from that snapshot. When that fails, the push stops and asks to run it again, or to upgrade CLEO when a newer one made that snapshot. When the snapshot is gone for good, the push goes on, says that it could not compare, and keeps naming the documents without bytes.
- A first snapshot for sync that was saved and not uploaded is compared before its upload, also when an older CLEO saved it. When it lacks a document, the message says how to cut a new one.
- On a project that syncs, `cleo cloud pull` brings missing files back from the snapshot this computer already has, and replaces a document file with wrong bytes; the damaged copy stays in `.cleo/backups/damaged-files`, which no snapshot carries. It keeps a file that only this computer edited. When the snapshot changed the same file, too, the pull refuses and replaces nothing.
- `cleo cloud verify --deep` reports a snapshot that Cleo Nexus lost as missing; it stopped with an error before.
