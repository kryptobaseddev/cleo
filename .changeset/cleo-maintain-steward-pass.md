---
id: cleo-maintain-steward-pass
tasks: [T14749, T14747]
kind: feat
summary: "new cleo maintain runs one bounded, locked BRAIN maintenance pass across every registered project; every dream entry now shares one per-store lock"
---

`cleo maintain` visits every NEXUS-registered project on this machine and runs
the reversible consolidation on each project's own store.

- One per-store dream lock (`.cleo/dream.lock`) now guards every consolidation:
  `cleo maintain`, the volume and idle triggers, the sentient Dream B pass, and
  `cleo memory dream|consolidate|dedup --apply`. The lock expires 60 s after its
  holder last refreshed it, and a live holder refreshes it every 10 s. A run that
  finds the lock held skips (`E_MAINTAIN_LOCKED`, `E_DREAM_LOCKED`). The
  in-process `dreamInFlight` and `lastDreamAt` guards are gone. The cooldown is
  now read from the store's last consolidation event, so one process can dream
  project A and then project B immediately. A run that loses the lock stops
  before its next step.
- `maintain` writes an attempt row (start time, pid, phase) to the local-only
  `background_jobs` table before any change. It closes the row as complete with
  the pass progress (`stoppedBy`, stores done, stores remaining), or as failed
  with a named code. An attempt left running by a killed run is marked
  `E_MAINTAIN_STALE` once its lease expires. If only the lease lapsed after the
  work committed, the row is reclaimed and closed as complete.
- The time and memory budget is checked between consolidation steps. The store
  budget is checked between stores. Defaults are 300 s, 1024 MB and 25 stores;
  set them with `--max-seconds`, `--max-rss-mb` and `--max-projects`. Stores the
  pass did not finish are visited first next time.
- NEXUS plasticity decay runs once per pass instead of once per project. It now
  decays from a stored last-decay time, so it no longer compounds when called
  repeatedly, and a second call at the same instant changes nothing.
- `maintain` never deletes from a synced table and never runs `brain compact`
  or a purge.
