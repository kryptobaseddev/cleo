---
id: t16168-refused-writes
tasks: [T16168]
kind: fix
summary: A write an earlier release refused because its place or number was taken comes back after the upgrade
---

The next sync tries each such write once more, so a criterion that was missing on one device appears there. When a task from another device still waits for its number, `cleo cloud sync` and the briefing name the device that has to be updated and synced.
