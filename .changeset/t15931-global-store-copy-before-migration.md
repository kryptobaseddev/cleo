---
id: t15931-global-store-copy-before-migration
tasks: [T15931, T16837]
kind: fix
summary: After an update CLEO copies the global store before it changes its schema, as it does for a project store
---

The copy is a backup of the type `migration` in the global backup folder. Restore it with `cleo restore backup --scope global --id <id>`. Ten are kept at most, within five times the size of the store, and the new one always stays. Several commands at once make one copy; the others wait.

When the copy cannot be written, for example on a full disk, no migration of the global store runs and the command says why. Free space or make the backup folder writable, then run the same command again. Half a copy that a killed process left is removed first.

For project stores too: an update that fails again and again uses one copy while the store does not change, and removes no older backup; the rotation runs once the update has worked. The error names the copy and how to go back to it. To stay on the old state, use the CLEO version from before, because this one tries the update again.
