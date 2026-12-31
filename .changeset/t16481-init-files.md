---
id: t16481-init-files
tasks: [T16481]
kind: chore
summary: cleo init and cleo upgrade no longer look for a starter bundle and a pull request template that the packages stopped carrying
---

Nothing was copied from either since they left the packages, so `cleo init` writes the same files as before, the agent templates included. In a project without agents, `cleo upgrade` no longer makes the empty folder `.cleo/cant/agents`.

The check of the packed install now records every file that `cleo init` looks for in the installed packages. It fails when the repository has such a file and the package does not, and on every warning of `cleo init` that is not known.
