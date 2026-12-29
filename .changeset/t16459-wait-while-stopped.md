---
id: t16459-wait-while-stopped
tasks: [T16459]
kind: fix
summary: Changes wait on the device while sync of their project is stopped
---

When the owner or Cleo Nexus stops sync of a project, or the project moves to readable sync, `cleo cloud sync` keeps the unsent changes and still receives. It no longer tells the store to rebind. `cleo cloud status` says since when sync is stopped and how many changes wait. Until the stop ends, each run asks with one small read instead of sending the changes again.
