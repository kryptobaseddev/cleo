---
id: t15931-global-store-copy-before-migration
tasks: [T15931]
kind: fix
summary: After an update CLEO copies the global store before it changes its schema, as it does for a project store
---

The copy is a backup of the type `migration` in the global backup folder. Restore it with `cleo restore backup --scope global --id <id>`. Ten are kept at most, within five times the size of the store, and the new one always stays. Several commands at once make one copy; the others wait.

When the copy cannot be written, for example on a full disk, the global store is not changed and the command says so. Free space or make the backup folder writable, then run the same command again. A copy that breaks off leaves no half backup behind, for project stores too.
