---
id: hot-reads-without-zod
tasks: [T15077]
kind: perf
summary: "show, find and current load about 400 modules instead of 500-570, and docs fetch loads one YAML library"
---

Every store command loaded zod (about 75 modules) and the contracts schema
modules built on it, because a few store modules validated rare payloads
(a recovery marker, a held sync op, a structured acceptance gate) with schemas
built at module load. Those schemas are now built on first use, the checks a
read runs on every open (store generation, the sticky archive, the server clock,
backup sidecars) validate without zod, and the hot paths import LAFS from its
leaf modules instead of its barrel. `docs fetch` no longer loads the CAAMP skill
library, so its graph holds one YAML library (`yaml`) instead of three.
