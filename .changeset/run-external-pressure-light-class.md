---
id: run-external-pressure-light-class
tasks: [T15243]
kind: fix
summary: "cleo run --wait reports queue position and live aggregated top memory holders under external pressure, fixes fail-fast timer resets and measuredSmall, and adds bounded --class light"
---

Fixes five root causes under external memory pressure (`T15243`, `D11296` Q9 Option C):

- **Immediate queue position and live blockers:** `memoryGateWaitingLine` and `memoryGateReporter` now accept queue position (`position N of M`), `admit()` passes live queue position and refreshed readings immediately at `t=0`, and `holderReport()` reads live `seenDoc` instead of stale `first.doc`.
- **Reliable macOS top-memory probe and aggregation:** raised `TOP_MEMORY_TIMEOUT_MS` from `2000` to `5000` ms, replaced permanent `topFailed = true` poisoning with a `120s` cooldown (`TOP_MEMORY_COOLDOWN_MS`), and added `aggregateMemoryConsumers()` so multi-process apps (such as multiple Roblox Studio windows) report combined footprint and PIDs.
- **Deterministic external-pressure fail-fast:** `isExternallyHeld()` ignores latch-admitted light runs (`admittedBy === 'latch'`), and `updateExternalHold()` tracks cumulative external hold time with a `30s` continuous non-held decay window so brief flickers or light checks cannot stretch 2-minute fail-fast into 10–20 minute stalls.
- **Fixed `measuredSmall` predicate:** `admitSmallThroughLatch()` now checks `footprintBytes <= LIGHT_FOOTPRINT_BYTES` instead of `< LIGHT_FOOTPRINT_BYTES`, unblocking runs whose measured peak clamped to `1 GiB`.
- **Bounded `--class light` (aliases `lint`, `check`):** added `light` to `ResourceClass` and `RUN_CLASS_ALIASES` with `512 MiB` (native linters) or `1 GiB` (single-file tests / Node linters) static budget, `max(4 MiB, ceil(peak * 1.5))` calibrated charge, enforced `1 GiB` V8 heap, `1` worker, and an active `1.5 GiB` process-tree `phys_footprint` watchdog (`SIGTERM` then `SIGKILL`). Admits 1 bounded light run under external pressure when `reclaimable >= 2 GiB` and non-critical, plus the `D11296` Q9 Option C exemption for macOS dynamic swap `>= 90%` at `warning` kernel pressure with `reclaimable >= 4 GiB`.
