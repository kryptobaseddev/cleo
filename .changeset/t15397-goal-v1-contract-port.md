---
id: t15397-goal-v1-contract-port
tasks: [T15397]
kind: feat
summary: The full goal/v1 contract moves into CLEO - contracts gain workstreams, autonomy.level and a published JSON Schema; @cleocode/core/goal exports the parser, renderer and lock
---

- **Contracts.** `@cleocode/contracts/goal-contract.js` now matches CLEO Goal's
  `src/contract/types.ts` field for field: `workstreams` (T169),
  `autonomy.level` with its policy table (T170), `visit_new_projects`,
  `continue_past_budget`, and `cleo.saga`/`cleo.epics` (T171), plus the
  const data CLEO Goal keeps beside its types. The strict zod schema lives in
  `@cleocode/contracts/goal-contract-schema.js` (outside the barrel) and is
  published as `schemas/goal-contract.schema.json`.
- **Core.** `@cleocode/core/goal` is a real package export (the ADR-097 A1
  seam), loaded by dynamic import only. Its `contract` namespace is CLEO
  Goal's parser (diagnostics, durations, counts, check keys), the byte-stable
  system-block renderer, the lock (sha256 of the raw bytes), the ADR guard,
  `priorityWeight` and `gateForCheck`, ported unchanged.
- **Parity.** A test pins the lock, issues, parsed contract and both renders
  byte for byte against golden values generated from open-goal f2c49d53 over
  its 31 tracked goal.yaml files and 5 synthetic contracts.
