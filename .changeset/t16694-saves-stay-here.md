---
id: t16694-saves-stay-here
tasks: [T16694]
kind: fix
summary: What agents save with cleo save, and every file copy the write hook made, stays on this computer
---

v2026.12.29 and v2026.12.30 sent these texts to your other devices when a project syncs, and put them into cloud snapshots and exported bundles. Now they leave the computer on none of these ways, also not when an older version had them waiting to be sent, or when an old copy of the store lies in `.cleo`.

Backups on this computer (`cleo backup add`) keep them. A bundle you export or a restore on another computer does not have them.
