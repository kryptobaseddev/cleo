---
id: t16812-doctor-names-backups
tasks: [T16812]
kind: fix
summary: 'cleo doctor now sees every backup that cleo backup list shows for a project, and names the one to restore'
---

A store that lost its tasks, and whose only backup came from `cleo backup add`, was told "0 tasks and no backups exist" with exit 0. The wipe check read only the automatic `tasks-*.db` snapshots. Now it reads the same list as `cleo backup list`, with the copies a restore kept and those in the old `.cleo/backups/snapshot/` folder.

- Doctor names the newest backup that holds tasks and that a restore accepts, with the command for its kind (`--id` or `--snapshot`), and exits 2. It says why a newer one is passed over: damaged, incomplete, or of another project. An incomplete one is named only when there is no complete one.
- A missing store gets the same answer.
- It asks each backup for one row, and checks in full only the one it names. A new project with fifty large snapshots took doctor seconds before.
- `cleo backup list` shows the restore command for backups in the old folder, which `--id` does not find.

Backups of the global store hold no tasks, so they are not offered.
