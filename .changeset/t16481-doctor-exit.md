---
id: t16481-doctor-exit
tasks: [T16481]
kind: fix
summary: 'cleo doctor now exits 2 when its overall result is error; it used to exit 0. Scripts that stop on a non-zero exit will notice. Warnings still exit 0.'
---

The same holds for `cleo admin health`. Every exit 2 of plain `cleo doctor` now has a failing check in the report: `dependency_cycles` (was a warning), `saga_hierarchy` and `agent_migration_conflicts` (both new), each with a count and the command that shows or mends it. An agent migration conflict now clears once it is mended and `cleo migrate agents-v2` has run again, or when the file is gone. Studio's Project Doctor still shows the report on exit 2.
