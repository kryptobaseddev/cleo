---
id: t16325-signed-out-restore
tasks: [T16325]
kind: fix
summary: "cleo cloud restore works again when every earlier device was signed out or removed: when the backup or a change after it was signed by such a device, it checks that device's whole history, names it, asks once, and refuses anything its key signs later. A restore now ends at the current state, or says that the copy is not current and what to run."
---
