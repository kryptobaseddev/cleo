---
id: t15933-damaged-store-stops
tasks: [T15933]
kind: fix
summary: "a damaged cleo.db is no longer replaced by an emptier one while the command reports success; commands stop with E_DB_CORRUPT until cleo doctor repair-store runs"
---

With a corrupt global store, `cleo maintain` (and `briefing`, `resume`, `doctor`
and even `show`) quarantined the file, went on with a new store holding only the
current project, and reported success. A project store behaved the same way, and
a store emptied to zero bytes was replaced with no message at all.

- A command that opens a damaged store repairs it by itself only when every
  table was read completely, so no row was lost (a damaged index, for example).
  Otherwise nothing is replaced: every command stops with `E_DB_CORRUPT`, naming
  the quarantined original, what is still readable, and the newest verified
  backup with its date.
- **Behaviour change:** a badly damaged store no longer heals on open even when
  a good backup exists. The backup is older than the store, so using it can drop
  newer work, and an ordinary command, perhaps a read, must not decide that
  silently. `cleo doctor repair-store` restores it in one step, with no owner
  action, for the global and the project store.
- The repair says which backup it used, from when, how many rows only one side
  had, and what may be missing. Until someone runs
  `cleo doctor repair-store --acknowledge-loss`, every command that opens the
  store repeats this as `W_DB_POSSIBLE_LOSS`. The acknowledgement records who and
  when beside the damaged original, which is kept.
- A zero-byte store is treated as damaged when there is evidence it was in use:
  a backup, a quarantine, the device heartbeat stamp, or the project's row in the
  global registry. A real first run is unchanged and silent.
- Repeated commands on a stopped store refuse at once instead of copying and
  examining the damaged file each time.
