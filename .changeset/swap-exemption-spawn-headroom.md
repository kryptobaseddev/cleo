---
id: swap-exemption-spawn-headroom
tasks: [T15060]
kind: fix
summary: "a shrunken, nearly full macOS swap file no longer refuses spawns at normal kernel pressure when memory covers one worker"
---

macOS sizes its swap file dynamically and shrinks it after a leak is killed, so
on 2026-12-18 a 14 GB swap file held 12.7 GB (90.4%) while 14.5 GB was
reclaimable and the kernel reported normal pressure. The critical-memory veto
exempted full swap only when headroom reached a quarter of RAM (16 GiB on
64 GiB), so every spawn was refused. The normal-kernel exemption now needs one
heavy worker's footprint (`GIB_PER_WORKER`, 6 GiB, capped at the RAM-derived
headroom floor on small machines). A warning or critical kernel level, or an
unknown kernel or headroom reading, still refuses, naming the measured values
and the top memory holders.
