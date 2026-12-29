---
id: t16410-missing-argument-fails
tasks: [T16410]
kind: fix
summary: '`cleo add`, `update`, `verify`, `import` and `schema` called without the argument they need now exit 1 with one error envelope that names it, instead of printing their help and exiting 0. For every command, the `fix` of an argument error is now the one-line usage of the command that was called. `--help` and a bare command group such as `cleo docs` still exit 0.'
---
