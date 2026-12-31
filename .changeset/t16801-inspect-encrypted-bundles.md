---
id: t16801-inspect-encrypted-bundles
tasks: [T16801]
kind: fix
summary: "cleo backup inspect reads the encrypted bundles that cleo backup export makes"
---

`cleo backup inspect` answered `Unsupported encrypted bundle version 2` for every bundle made with
`cleo backup export --encrypt`. It now shows such a bundle: scope, every project and global section,
the stores with their key counts, the files, and the projects that were left out. It checks the
whole bundle before it shows anything and writes nothing to disk. An unencrypted bundle, which was
shown without sections and counts, gets the same report.
