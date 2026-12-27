---
id: repair-notice-scope
tasks: [T15968]
kind: fix
summary: "Keep possible-loss warnings visible during dry runs and acknowledgements for another store."
---

`cleo doctor repair-store` rejects `--dry-run` with `--acknowledge-loss` before it
records an acknowledgement. Inside a project, each acknowledgement applies to
one store. The warning for the global store now includes `--global`.
