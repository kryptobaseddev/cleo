---
id: t16694-saves-stay-here
tasks: [T16694]
kind: fix
summary: What agents save with cleo save, file copies of the write hook and stored goals stay on this computer
---

v2026.12.29 and v2026.12.30 sent these texts to your other devices when a project syncs, and put them into cloud snapshots and exported bundles. Now they leave the computer on none of these ways, also not when an older version had them waiting to be sent, or when an old copy of the store lies in `.cleo`.

Stored goals and the goal folders in `.cleo` never went out with a sync, but cloud snapshots and bundles had them. They no longer do. What a goal waits for and the result it saw did sync; both stay on this computer now, too. A snapshot an older version made still restores and pulls; its goals and saves are left out, and yours stay as they are.

An older version does not read snapshots this one makes. It would take the missing goals for deleted ones and remove its own, so it asks for an update instead. Until then it can neither restore nor push a snapshot of that project, nor of the global store once a newer version has pushed one; sync goes on.

Backups on this computer (`cleo backup add`) keep all of this. A bundle you export or a restore on another computer does not have it.

The first snapshot without goals has fewer files than the one before. When another computer made that one, Cleo Nexus takes the new one only because CLEO names the goal parts, after comparing the file lists. If any other file or database is missing, too, the snapshot is refused as before.

What was sent before stays: these saves and copies are still, encrypted, on Cleo Nexus and in the stores of the computers that pulled them. Deleting one here does not remove those.

If an older version had already packed such rows for sending, the sync stops before that package, says how many rows it holds, and keeps everything. If you do nothing, sending stays stopped, changes of other computers still arrive, and nothing is lost. `cleo project link --rebind` and then `cleo cloud sync` send the rest without these rows; they remain in this store. The old id is not retired on Cleo Nexus by that (T16747): a CLEO process that still runs from before, or a copy of the store with the old id, could still send the held package.
