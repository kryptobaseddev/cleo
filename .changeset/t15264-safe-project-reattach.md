---
id: t15264-safe-project-reattach
tasks: [T15264]
kind: fix
summary: Show the local device and CLEO home behind a project replica and prevent accidental rebinds
---

Check `cleo cloud status` before linking. Use the binding home to keep the replica. For older projects, restore the original device ID and replica registry if status cannot verify the home. An explicit `cleo project link --rebind` creates a new replica and queues unsent edits for replay before the next push.
