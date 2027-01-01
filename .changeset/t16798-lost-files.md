---
id: t16798-lost-files
tasks: [T16798]
kind: feat
summary: A snapshot no longer loses files without a word
---

Before `cleo cloud push` uploads a snapshot, it compares the names of all files with the last snapshot of this computer. A sudden large loss stops the snapshot: a whole folder, or more than a fifth of the files. The message names the files and the pull that brings them back; changes still sync. Other missing files are a warning that `cleo cloud status` shows until they are back or `cleo cloud push --confirm-missing` says that they were removed on purpose. That never covers the bytes of a document the store still refers to. `cleo cloud status` also shows a snapshot that was refused for such bytes, and a computer without a list of the last snapshot reads it from the snapshot or says that it could not compare. On a project that syncs, `cleo cloud pull` now brings missing files back from the snapshot this computer already has, and keeps what was edited here.
