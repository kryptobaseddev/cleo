---
id: t16843-macos-group-eperm
tasks: [T16843]
kind: fix
summary: "A captured command on macOS no longer reports a false 'kill EPERM' when its process group has already exited."
---

macOS answers `EPERM` for a process group that holds only exited processes
which are not collected yet. The capture clean-up now asks the group again
after its leader is collected, and reports the error only if the group still
refuses the signal.
