---
id: t16817-keep-the-last-backup-with-tasks
tasks: [T16817]
kind: fix
summary: 'No rotation or clean-up deletes the newest backup that holds the tasks while the newer ones hold none, or far fewer'
---

After the tasks of a project were lost, a few more backups, made by hand or automatically, rotated the only one that still held them away.

- **The rule.** The newest backup that holds tasks stays while every newer one holds none, or less than half of four or more. For the global store this counts memory entries and registered projects. A newer backup counts only when its content is sound and it is not of another project. At most one backup more is kept for this, and it takes no room of the byte cap. When a second loss follows, an older backup with more tasks goes before a newer one of fewer than twenty.
- **Where it holds.** The count cap of `cleo backup add`, pre-migration and automatic global copies; the byte cap; the retention of session-end snapshots; `cleo admin cleanup backups`, which now lists what it kept under `kept`; and `cleo doctor legacy-backups --prune`.
- **The message.** The first `cleo backup add` after such a drop says so in one warning (`W_BACKUP_CONTENT_DROPPED`), with the backup that is kept and the command to look at it. The exit code stays 0.
- **The order.** Rotation, session ready and the automatic recovery now go by the time in the record or the name of a backup, not by the time of its file.
- `cleo backup list` shows under `holds` how much a new backup holds.
