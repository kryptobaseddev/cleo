---
id: cleo-maintain-steward-pass
tasks: [T14749]
kind: feat
summary: "new cleo maintain runs one bounded, locked BRAIN maintenance pass across every registered project"
---

`cleo maintain` visits every NEXUS-registered project on this machine and runs
the reversible consolidation on each project's own store.

- Each store is guarded by a lock with a 60 s time to live that its holder
  refreshes. A second run started at the same time skips the store with
  `E_MAINTAIN_LOCKED`.
- An attempt row (start time, pid, phase) is written to the local-only
  `background_jobs` table before any change. It is closed as complete, or as
  failed with a named code. An attempt left running by a killed run is marked
  `E_MAINTAIN_STALE` once its lease expires, and the next run proceeds.
- The pass stops before the next store once its time, memory or store budget
  is spent (defaults: 300 s, 1024 MB, 25 stores; set them with `--max-seconds`,
  `--max-rss-mb` and `--max-projects`). It reports which stores remain, and
  the next pass visits those first.
- It never deletes from a synced table and never runs `brain compact` or a purge.
