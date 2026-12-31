---
id: t16798-lost-files
tasks: [T16798]
kind: feat
summary: A snapshot no longer loses files without a word
---

Before `cleo cloud push` uploads a snapshot, it compares the names of the files with the last snapshot of this computer. Missing document bytes the store still refers to stop the snapshot, and so does a sudden large loss: a whole folder, or more than a fifth of the files. The message names the files and the pull that brings them back; changes still sync. On a project that syncs, `cleo cloud pull` now brings missing files back from the snapshot this computer already has, and replaces nothing. Other missing files are a warning that `cleo cloud status` shows until they are back or `cleo cloud push --confirm-missing` says that they were removed on purpose.
