---
id: t16181-akb-memory-export
tasks: [T16181]
kind: chore
summary: "The AKB memory pilot can export a synthetic store into a new AKB file and prove that it matches"
---

Off by default, and no command reaches it. The export builds a new file beside the
old one, reads it back, compares every cell with the snapshot, and only then puts it
in place. It refuses the default CLEO home and any store in a folder named `.cleo`.
