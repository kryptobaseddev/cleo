---
id: t16481-init-files
tasks: [T16481]
kind: chore
summary: cleo init and cleo upgrade no longer look for a starter bundle and a pull request template that the packages stopped carrying
---

Nothing was copied from either since they left the packages, so `cleo init` writes the same files as before, the agent templates included. In a project without agents, `cleo upgrade` no longer makes the empty folder `.cleo/cant/agents`.

The check of the packed install now records the files that `cleo init` looks for in the installed packages through Node's file functions, and the modules it cannot load. It fails when the repository or its build has such a file and the package does not, and on a warning of `cleo init` that is not known. It does not see what a shell, a worker, a native module or a child with its own environment reads, and it does not judge third-party packages or the skills, which `cleo init` does not read.
