---
id: t15656-continuity-gate
tasks: [T15656]
kind: test
summary: "CI proves on the built CLI that agents resume and recover every seeded fact after a clean end, a crash, a restart, a contested takeover or an adoption race."
---

`node scripts/lead-recovery-rehearsal.mjs --synthetic` creates its own store in a temporary home, runs a fixed answer key with negative controls, and exits 1 on any miss.
