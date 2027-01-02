---
id: t16781-restored-twice
tasks: [T16781, T16747]
kind: fix
summary: A project restored twice from the same backup syncs again
---

After the same backup of a project was put back twice, or a backup from before `cleo project link --rebind`, Cleo Nexus answered that the old id of the store is retired already, and the store never synced again. The store goes on now. It also takes its own notice about the old id back when Cleo Nexus did not accept it, so that other computers keep the true one.
