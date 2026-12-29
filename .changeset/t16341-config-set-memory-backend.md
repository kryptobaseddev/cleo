---
id: t16341-config-set-memory-backend
tasks: [T16341]
kind: fix
summary: cleo config set refuses an unknown value for brain.backend
---

`cleo config set brain.backend banana` answered ok, and only the reader rejected the value later. The command now fails, names the allowed values (`sqlite`, `akb`) and changes no file, in the project and in the global config. The same holds when the whole `brain` object is set. The reader and the command take the values from one list in contracts.
