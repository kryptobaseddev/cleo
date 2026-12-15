---
id: ci-unit-shard-hang-guard-nits
tasks: [T14902]
kind: fix
summary: "Hang guard follow-ups: macOS step limit 85 min, kill a vitest that left its process group, name a file that hangs while loading, memory check on macOS, macos-main.yml runs through the wrapper"
---

Review nits on #3155. The macOS unit step limit rises from 80 to 85 minutes (the longest recent run took 77.5; the job limit stays 90). A hung run is killed by process tree as well as process group, so a vitest that pnpm put in its own group is not orphaned. The hang reporter tracks a file from when it is queued, so a hang while it is still loading names it. The out-of-memory check reads memory_pressure on macOS. macos-main.yml runs its unit shards through scripts/ci-flaky-quarantine.mjs with a 45-minute step timeout.
