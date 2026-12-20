---
id: launchpad-onboarding-state-machine
tasks: [T15313]
kind: feat
summary: "add core Launchpad onboarding state machine, atomic locked run store, read-only DETECT, unified PLAN, and fail-closed upgrade auditing"
---

Adds the single core-owned, resumable CLEO Launchpad onboarding engine
(`@cleocode/core/onboarding`, D11298) with shared contracts in
`@cleocode/contracts/onboarding.js`:

- Pure deterministic state-machine transition module (`state-machine.ts`) across
  all 25 states and the 8-stage visual progress model, with a recursive
  secret-free guard rejecting credentials or tokens before persistence.
- Atomic, cross-process locked local run-record store (`run-store.ts`) under
  `<cleoHome>/onboarding/` persisting `runId`, versions, opaque `projectIds`,
  `avenue`, per-stage status, backup manifest receipt, migration receipts,
  sync choice, secret-free entitlement state, and offer preference.
- Strictly read-only `DETECT` stage (`detect.ts`) aggregating package metadata,
  semver update cache, CAAMP provider capabilities, and immutable read-only
  doctor probes with zero store-migrating opens or filesystem mutations.
- Unified `PLAN` builder (`plan.ts`) generating identical ordered stage/step
  plans for fresh and existing installs (no-op migration branches on fresh
  installs) and fail-closed executor (`executor.ts`) that enters
  `RECOVERY_REQUIRED` whenever any required upgrade action is neither applied
  nor skipped.
- Replaces silent `catch { /* best-effort */ }` blocks in
  `packages/core/src/upgrade.ts` with explicit `status: 'error'` actions so
  upgrade failures are never swallowed.
