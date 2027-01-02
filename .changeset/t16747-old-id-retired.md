---
id: t16747-old-id-retired
tasks: [T16747]
kind: fix
summary: cleo project link --rebind retires the old id of the store on Cleo Nexus
---

After `cleo project link --rebind`, or when a computer was enrolled again, the old id of the store stayed open on Cleo Nexus. The next `cleo cloud sync` retires it now, at the last package Cleo Nexus took from it. What was packed later goes out under the new id. When another computer holds the old id, it stays as it is.
