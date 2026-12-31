---
id: t16481-doctor-exit
tasks: [T16481]
kind: fix
summary: 'cleo doctor now exits 2 when its overall result is error; it used to exit 0. Scripts that stop on a non-zero exit will notice. Warnings still exit 0.'
---

**For scripts, CI jobs and command gates that run plain `cleo doctor` or `cleo admin health`:** exit 2 now means that the report says `"overall": "error"`. The envelope is printed as before, with `success: true`. The reason is every entry of `data.checks` with `"status": "fail"`; its message names the command that mends it where there is one. A project whose store is gone is such an error, also after `git clean -x` took its backups too: the registry of this computer still knows that there was a store. A fresh clone is a warning, and so is such a loss when `CI` is set or `.git` is newer than the lost store: a workspace that is made or cleaned for each run exits 0. It names `cleo cloud restore <project>` first, for a project in Cleo Nexus, because a restore refuses once a new store holds data, and then `cleo init`. A store in a read-only folder is no error as such: doctor reads what it can and says so. `cleo doctor --comprehensive` keeps its exit code: read `data.healthy` there. Warnings exit 0, and a store that cannot be read still exits 3.

Every exit 2 now has a failing check in the report: `dependency_cycles` (was a warning), `saga_hierarchy` and `agent_migration_conflicts` (both new). These three made plain `cleo doctor` exit 2 before, but the JSON did not say so. An agent migration conflict now clears once it is mended and `cleo migrate agents-v2` has run again, or when the file is gone.

A new project no longer gets a false "WIPE ALERT" after a session that ended before the first task: the alert needs a backup that holds tasks, or one that cannot be read. It now names that backup and a restore command that works, and names none for a backup that a restore would refuse. The saga check reads all sagas and members, where it read the first ten, and doctor is much faster on a large project. Without a bound session, `cleo doctor` no longer creates an empty store where one is missing. Studio's Project Doctor still shows the report on exit 2.
