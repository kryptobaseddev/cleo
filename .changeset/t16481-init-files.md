---
id: t16481-init-files
tasks: [T16481]
kind: fix
summary: cleo init and cleo upgrade no longer look for files the package stopped carrying, so the "identity skipped" warning is gone
---

- `cleo init` and `cleo upgrade` no longer look for `CLEOOS-IDENTITY.md`, `team.cant` or the starter bundle's `agents/` folder, and `cleo init` no longer looks for a pull request template. The packages stopped carrying these on purpose, so nothing was ever copied. The worker templates are installed as before.
- `cleo doctor` no longer reports a missing global `CLEOOS-IDENTITY.md` as a failure; its advice, `cleo upgrade`, could not create the file. An identity file you have, global or in `.cleo/`, is still read.
