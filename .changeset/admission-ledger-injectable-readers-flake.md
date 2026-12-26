---
id: admission-ledger-injectable-readers-flake
tasks: [T15301]
kind: fix
summary: "admit() honors injected probe and processTable readers; admission-ledger, docs-add-content, and provider-verification tests stop racing live host state"
---

`admit()` now accepts an optional `processTable` reader for wait-cycle holder
reports and uses an injected `probe.startedAt(pid)` instead of shelling out to
`ownProcessStartedAt()` when `opts.probe` is provided (production defaults are
unchanged).

Every `admission-ledger.test.ts` test now injects deterministic `pid`, `probe`,
`facts`, `topMemory`, `processTable`, and `sample` readers so none collides with
the live worker PID or reads live host processes (fixing gh#3333–#3337,
gh#3072, and gh#2802). The `docs-add-content.test.ts` projection-capture test
pre-warms SQLite schema migrations before starting the 2 s foreground budget
(fixing gh#3317), and `provider-verification.test.ts` polls `/proc/<pid>/stat`
past Linux's transient `exit_files()` to `exit_notify()` window (fixing
gh#3306).
