---
id: cloud-sync-writer-turns
tasks: [T15192]
kind: fix
summary: "cloud sync no longer locks CLI writers out for minutes: apply frames are about 3x shorter, writers get a turn between frames, each stream's apply stops after 30 s, and only one sync runs per machine"
---

A store with a backlog of staged own echoes (cleocode: 7,669 after the
2026-12-18 rebinds) made `cleo cloud sync` and the automatic sync hold the
write lock in back-to-back apply frames of 6 to 9 s for as long as the backlog
lasted. A CLI write waiting in `busy_timeout` almost never caught the gap
between two frames, so it failed with `database is locked`.

- The apply write API reuses its prepared statements. Preparing a write on a
  table recompiles every trigger on it, which was most of a frame's time.
- After a frame that held the lock 100 ms or more, the applier leaves it free
  for 150 ms (longer than SQLite's longest busy-handler sleep), so a waiting
  writer always goes next.
- `cloud sync` stops starting apply pages after 30 s per stream. The rest
  stays staged for the next sync and is counted in the stream's `held`.
- One sync per machine: a second `cleo cloud sync` is refused with
  `E_NEXUS_VAULT_STORE_BUSY`, and an automatic sync is `busy` (no warning).
  An automatic sync is `deferred` while another process holds a writer lease
  on either store.
