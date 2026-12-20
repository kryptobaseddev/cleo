---
id: t15264-safe-project-reattach
tasks: [T15264]
kind: fix
summary: Show the local device and CLEO home behind a project replica and prevent accidental rebinds
---

Check `cleo cloud status` before linking. Use the binding home to keep the replica, or `cleo project link --rebind` to create a new one deliberately.
