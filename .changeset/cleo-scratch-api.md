---
id: cleo-scratch-api
tasks: [T15068]
kind: feat
summary: "every temp dir CLEO creates goes through one scratch API under a CLEO-owned root, with owner, purpose and expiry; arch gate 45 refuses new raw mkdtemp/tmpdir()"
---

Temp dirs were made ad hoc in `os.tmpdir()` and leaked when a process
crashed (D11282).

- `getCleoScratchRoot()` in `@cleocode/paths` names a CLEO-owned root in the
  per-platform cache dir (`~/Library/Caches/cleo/scratch`,
  `~/.cache/cleo/scratch`).
- Core's `allocateScratch`, `releaseScratch` and `sweepScratch` allocate
  there, write an owner, purpose, pid and expiry record beside each dir, and
  remove expired dirs and crash leftovers. A sweep never deletes a git
  worktree. The first allocation in a process sweeps its root once.
- Evidence capture, merged-gate checkouts, release changeset parsing, store
  repair and probes, backup staging, vault work dirs and agent installs moved
  off `os.tmpdir()`.
- Arch gate 45 (`scripts/lint-no-raw-tmpdir.mjs`) fails on net-new raw
  `mkdtemp`/`tmpdir()` calls outside the API; the per-file baseline only
  shrinks.
