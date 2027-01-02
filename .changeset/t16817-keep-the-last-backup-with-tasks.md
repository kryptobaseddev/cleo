---
id: t16817-keep-the-last-backup-with-tasks
tasks: [T16817]
kind: fix
summary: 'No rotation or clean-up deletes the newest backup that holds tasks, nor the larger one from before a loss'
---

After the tasks of a project were lost, a few more backups, made by hand or automatically, rotated the only one that still held them away.

- **The rule.** The newest sound backup that holds tasks always stays. Beside it stays the one that holds the most, when that is four tasks or more and over twice as many: the state before a loss, also before one in steps. For the global store the same goes for memory entries and for registered projects, each on its own. So up to two backups more are kept, for each kind, and they take no room of the byte cap. The set is decided before a pass deletes anything.
- **The way out.** Whoever deleted tasks on purpose lets the larger one go with `cleo backup release <id> --reason "<why>"`. The newest with tasks stays all the same, and the answer says so. To end a `cleo backup keep` gives nothing up, and a restore ends every giving-up.
- **Limit.** Backups made while the clock ran more than a day ahead count as the oldest once it is right again.
- **Where it holds.** The count cap of `cleo backup add`, pre-migration and automatic global copies; the byte cap; the retention of session-end snapshots; `cleo admin cleanup backups`, which now lists what it kept under `kept`; and `cleo doctor legacy-backups --prune`.
- **What counts.** Every finished copy, whatever its name. A file still being written, or left by a process that was killed (`cleo.db.tmp-<pid>` and its like), never does, so it cannot take the place of the good backup.
- **The proof of a migration rollback** no longer fails on the lock records of running processes, which a copy leaves out. It names those two tables as skipped and compares every other one as before.
- **The message.** The first `cleo backup add` after such a drop says so in one warning (`W_BACKUP_CONTENT_DROPPED`), with the backups that are kept, the command to look at the newest, and the way out. The exit code stays 0.
- **The order.** Rotation, session ready and the automatic recovery now go by the time in the record or the name of a backup, not by the time of its file. A time more than a day ahead is passed over, for the list and doctor too.
- **Clean-up by age** no longer deletes the backup `<id>-2` together with `<id>`.
- `cleo backup list` shows under `holds` how much a new backup holds.
