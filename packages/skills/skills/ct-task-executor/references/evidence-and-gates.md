# Evidence and Gates

ADR-051 requires every `cleo complete <TASK_ID>` to be backed by
programmatic evidence. The executor MUST attach evidence atoms to each
gate before completing; the verify step re-validates them against git,
the filesystem, and the toolchain. This reference defines atom shapes,
canonical names, and the failure modes most often hit.

## The Gate Set

Every task carries six standard gates. Optional gates may be added per
task; the standard set is non-negotiable.

For PR work the merge sweep records these gates itself when the PR merges:
`pr:<n>;files:<changed paths>` for `implemented`, `ci:<n>` for `testsPassed`
and `qaPassed`, each with the `satisfies:` links an independent reviewer's
`met` verdicts bind (ADR-099). The atoms below are for no-PR work, typed
gates no CI job runs, and PRs merged before the sweep shipped.

| Gate | Meaning | Evidence kind |
|------|---------|---------------|
| implemented | Code change exists | `commit:<sha>` + `files:<list>` |
| testsPassed | Tests green | `ci:<pr>` after merge (with `evidence.ciSatisfies`); else `tool:test-affected` (with `testing.affectedCommand`), a targeted `test-run:<json>`, or `tool:test` |
| qaPassed | Lint + typecheck clean | `ci:<pr>` under the same conditions; else `tool:lint` + `tool:typecheck` |
| documented | Docs updated | `files:<docs-paths>` |
| securityPassed | Security scan or waiver | `tool:security-scan` or `note:<rationale>` |
| cleanupDone | Branch/cleanup summary | `note:<text>` |

Decision-only tasks (no code change; the deliverable is a recorded BRAIN
decision) use a distinct `implemented` atom shape:

```bash
cleo verify T### --gate implemented \
  --evidence "decision:D-arch-001;files:docs/research-note.md"
```

This shape eliminates the `CLEO_OWNER_OVERRIDE` path on decision-only
completion (per T1875).

## Atom Kinds

### `commit:<sha>`

The git commit SHA where the work landed. Re-validated for reachability
from HEAD at complete time. The SHA MUST be a full or short SHA that
`git rev-parse` resolves.

```bash
cleo verify T### --gate implemented \
  --evidence "commit:b8e723d78;files:packages/skills/.../references/triggers.md"
```

If the worktree's branch has been merged to main since the commit, the
atom still resolves. If the commit was rebased away, validation fails
with `E_EVIDENCE_STALE` — re-attach the new SHA.

### `files:<comma-list>`

Paths affected by the work. Re-validated by sha256 against the on-disk
file at complete time. If the file's contents change between verify
and complete (e.g. a later edit drifts the hash), validation fails with
`E_EVIDENCE_STALE`.

```bash
--evidence "files:packages/cleo/src/commands/release-plan.ts,packages/cleo/__tests__/release-plan.test.ts"
```

Use forward slashes; absolute or repo-relative paths both work.

### `tool:<name>`

Canonical tool name. CLEO resolves to the project's actual command via
`.cleo/project-context.json` (`testing.command`, `build.command`) with
per-`primaryType` fallbacks. Canonical names:

| Canonical | Resolves to (Node) | Fallback |
|-----------|-------------------|----------|
| `test` | `pnpm run test` | `cargo test`, `pytest`, `go test` |
| `build` | `pnpm run build` | `cargo build`, etc. |
| `lint` | biome / eslint | clippy, ruff |
| `typecheck` | `tsc -b` | mypy |
| `audit` | `pnpm audit` | `cargo audit` |
| `security-scan` | varies | varies |

Legacy aliases still work: `pnpm-test`, `tsc`, `biome`, `cargo-test`,
`pytest` all map to canonical names.

`tool:test-affected` runs `testing.affectedCommand` over the packages the
branch diff touches plus their dependents. It refuses (use `tool:test`)
when the change touches root config or no workspace package. Prefer it
to `tool:test` before merge. `cleo verify --fresh` bypasses the result
cache when a cached result is suspect.

### `ci:<pr>`

The merged PR's required CI checks, green on its merge commit (needs
`evidence.ciSatisfies: true`). Satisfies `testsPassed` and `qaPassed`
with no local run. The merge sweep records it for every PR whose body
names the task (`Closes:`/`Refs:`); record it by hand only for a PR merged
before the sweep shipped.

```bash
cleo verify T### --gate testsPassed --evidence "ci:1234"
cleo verify T### --gate qaPassed --evidence "ci:1234"
```

### `deploy:<provider>/<deploymentId>@<sha>|<probe-url>`

A probed deployment of `<sha>` (T14083). CLEO GETs the probe URL at verify:
it must return 2xx and name the deployed SHA in an `X-Commit` or `X-Version`
header or in the body, and that SHA must contain the task's implemented
commits. It satisfies only the gates the project lists in
`evidence.deploySatisfies`: none by default, and never `testsPassed` unless
listed. A probe naming no SHA is refused; serve the SHA, then verify again.
The probe URL must not carry the SHA itself (`/health?sha=…` is refused: an
echoing endpoint would prove nothing).

```bash
cleo verify T### --gate documented --evidence "deploy:railway/dpl_9f3c@1a2b3c4d|https://api.example.com/health"
```

### `ci-run:<runId>`

A green run of `.github/workflows/repeat-run.yml` (T14149). This route is for a
criterion that needs a heavy or repeated run, which you never run locally or
waive. CLEO checks the run on GitHub and its uploaded report: the workflow,
dispatched on the default branch, latest attempt green, every one of the N runs
green, and a commit that contains the task's implemented work. The repeated
test file must be one the task changed, or one a linked criterion names. It
links criteria and never satisfies `testsPassed` alone, so record it in the
same write as the gate's other evidence. Record a `ci-run:` within 90 days of
the run, the artifact's retention; completion doesn't need the artifact.

```bash
gh workflow run repeat-run.yml -f test=packages/core/src/x/__tests__/y.test.ts -f runs=50
cleo verify T### --gate testsPassed --evidence "ci:1234;ci-run:40812345678;satisfies:T####AC2"
```

A workflow-only change (every changed path a `.github/workflows/*.yml` file)
has no test to repeat (T14927). Record the green `push` run, on the default
branch, of each workflow it changed: those runs satisfy `testsPassed` on their
own. Workflow-only is judged from the diff of the recorded `implemented`
commits or PR, not from the declared files, so record `implemented` with
`commit:` or `pr:` first; `cleo complete` re-derives that diff and refuses the
run once `implemented` names more than it was judged against. The run must
contain the implemented commit, and at least one of its jobs must have run (a
run whose every job was skipped is refused).

```bash
cleo verify T### --gate testsPassed --evidence "ci-run:40812345679;satisfies:T####AC1"
```

### `test-run:<json-path>`

Path to a vitest JSON output file. Re-validated by hash. Preferred for
sharing test evidence across sibling tasks in the same wave, and for a
targeted run of only the test files your change touches.

```bash
pnpm vitest run path/to/changed.test.ts --reporter=json --outputFile=/tmp/vitest-out.json
cleo verify T### --gate testsPassed --evidence "test-run:/tmp/vitest-out.json"
```

The report must carry one of these counter sets (gh#1804, T13136). The first
set whose total is a number is read:

| Runner | Total | Passed | Failed | Skipped / todo |
|---|---|---|---|---|
| vitest `--reporter=json`, jest `--json` | `numTotalTests` | `numPassedTests` | `numFailedTests` | `numPendingTests`, `numTodoTests` |
| a runner's summary output (bun test, tsx --test) | `total` | `passed` | `failed` | `skipped`, `todo` |
| node --test summary | `tests` | `pass` | `fail`, `cancelled` | `skipped`, `todo` |

node:test's TAP output names no test files, so it cannot cover a change's
packages; record `node --test --test-reporter=junit` output instead, which
names each test's file (T14927).

A change to migration artifacts only (`.sql` files under a `migrations/`,
`migration/` or `migrate/` directory, or a drizzle folder whose
`meta/_journal.json` already exists on the base branch, plus drizzle's
`meta/_journal.json`, `meta/NNNN_snapshot.json` and `snapshot.json`) has no
test file to run. Record a migration
dry-run receipt as `test-run:` instead (T14927). Its command must run a known
migration tool (drizzle-kit, prisma, atlas, flyway, knex, …), directly or
through a package manager, with a dry-run switch, it must exit 0, and
it must name every changed artifact (journal and snapshots included) with
the sha256 of its bytes; the change must add or edit at least one `.sql`:
`{"kind":"migration-dry-run","command":["pnpm","drizzle-kit","migrate","--dry-run"],"exitCode":0,"migrations":[{"path":"db/migrations/0012_add_x.sql","sha256":"<hex>"}],"startTime":<epoch ms>}`.
Any other report that carries `"migrations"` is refused.
Source code in such a directory (`src/migration/*.ts`) is not an artifact, and
a change that also touches other paths needs a `test-run:` report or
`tool:test-affected` covering the whole change instead.

For example, `{"total":43,"passed":42,"failed":0,"skipped":1}`. Every count
must be a non-negative integer, and passed + failed + skipped/todo must equal
the total. A failure under any key (`numFailedTests`, `failed`, `fail`,
`cancelled`, `failures`, `errors`) refuses, whichever set supplied the total.
`exit` / `exitCode` must be a number, and a non-zero one is refused, as is a
report with no passed test. A report without a counter set, or with counts that
are not integers or do not add up, is refused with `E_EVIDENCE_INVALID`, and
the message names the keys or the arithmetic. A `test-run:` atom proves only
what its file says, so never write one by hand: `tool:test` and `ci:<pr>` are
what prove the run. Only a vitest/jest report lists the test files
it ran (`testResults`). In a workspace, a targeted report must cover every
affected package that has tests, so a summary report with no file list is
refused there: record `tool:test-affected` or `tool:test` instead.

### `decision:<decision-id>`

A BRAIN decision ID (e.g., `D-arch-001`) or an `AGT-*` provenance ID.
Validated by lookup against the brain.db; status MUST be `proposed` or
`accepted`. Used for decision-only tasks where the deliverable is the
decision itself, not code.

### `note:<text>`

Free-form rationale. Always permitted; used when no programmatic atom
applies. Notes appear in the audit log but do not gate validation —
they document, they do not prove. Reserve for `cleanupDone`,
`securityPassed` waivers, and rare edge cases.

## The Ritual

The full per-task ritual, in order:

No-PR work (PR work closes through the merge sweep instead):

```bash
# 1. Implement and verify locally (run only the failing/changed test files)
pnpm biome check --write .
pnpm run build && pnpm run typecheck
git add -p && git commit -m "feat(T###): <slug>"
cleo done T### --plan   # shows the evidence it will use: affected → ci → full

# 2. Capture evidence for each gate (commit SHA from step 1)
SHA=$(git rev-parse HEAD)
FILES=$(git diff-tree --no-commit-id --name-only -r HEAD | paste -sd,)

cleo verify T### --gate implemented --evidence "commit:$SHA;files:$FILES"
cleo verify T### --gate testsPassed --evidence "tool:test-affected"   # needs testing.affectedCommand (else tool:test); merged + evidence.ciSatisfies: ci:<pr>
cleo verify T### --gate qaPassed --evidence "tool:lint;tool:typecheck"   # merged + evidence.ciSatisfies: ci:<pr>
cleo verify T### --gate documented --evidence "files:docs/path/to/note.md"
cleo verify T### --gate securityPassed --evidence "note:no network surface"
cleo verify T### --gate cleanupDone --evidence "note:branch task/T### ready for merge"

# 3. Complete (CLEO re-validates everything)
cleo complete T###

# 4. Record learning
cleo memory observe "..." --title "..."
```

## Common Failure Modes

| Exit | Code | Cause | Fix |
|------|------|-------|-----|
| — | `E_EVIDENCE_MISSING` | Ran `verify --all` without `--evidence` | Re-run per-gate with atoms |
| — | `E_EVIDENCE_INSUFFICIENT` | Gate atom kind doesn't match required | See gate-atom table above |
| — | `E_EVIDENCE_TESTS_FAILED` | `tool:test` exit non-zero | Fix failing tests first |
| — | `E_EVIDENCE_TOOL_FAILED` | Lint/typecheck/etc exit non-zero | Fix source and re-run |
| — | `E_EVIDENCE_TOOL_VACUOUS` | Tool exited 0 but provably checked nothing (`tsc` without `-b` on a references-only tsconfig) | Add a covering `typecheck` script (e.g. `tsc -b`) or set `typecheck.command` in `.cleo/project-context.json` |
| — | `E_EVIDENCE_STALE` | Files or commit changed after verify | Re-verify before complete |
| — | `E_EVIDENCE_INVALID_DECISION` | Decision ID not found in BRAIN | Use `cleo memory decision-find` |
| — | `E_FLAG_REMOVED` | Tried `cleo complete --force` | `--force` removed per ADR-051 |

## Cache Behavior

Tool-evidence results are cached under `.cleo/cache/evidence/<key>.json`,
keyed on (canonical, cmd, args) and the tracked tree content under test:
two worktrees holding the same content, or a commit, rebase or amend that
leaves the tree unchanged, share one result. Parallel
verifies against identical state coalesce to one execution via a per-key
lock. Cross-worktree parallelism is bounded by a machine-wide per-tool
semaphore at `~/.local/share/cleo/locks/tool-<canonical>/`.

Tune with `CLEO_TOOL_CONCURRENCY_<TOOL>=<n>` (`0` disables). For most
worker agents this is set-and-forget; the orchestrator handles tuning.

The wall-clock deadline per tool run defaults to 300000 ms (5 min). On
loaded CI runners a suite can legitimately exceed that; raise it per tool
with `CLEO_TOOL_TIMEOUT_<TOOL>=<ms>` (positive integer — invalid values
are rejected with a clear error, not silently ignored).

## The Emergency Override

In rare incident-response scenarios, the override exists:

```bash
CLEO_OWNER_OVERRIDE=1 \
CLEO_OWNER_OVERRIDE_REASON="incident 1234 hotfix" \
  cleo verify T### --all --evidence "note:owner-approved"
```

The override appends to `.cleo/audit/force-bypass.jsonl`. Use only when
the owner has explicitly authorized — never as a routine shortcut to
skip gates.

## What NOT to Do

- ❌ Run `cleo complete` without verifying tests actually ran
- ❌ Run `cleo verify --all` without `--evidence` (REJECTED post-ADR-051)
- ❌ Use `cleo complete --force` (REMOVED post-ADR-051)
- ❌ Skip `cleo memory observe` on non-trivial tasks
- ❌ Self-attest without programmatic proof
- ❌ Modify files between `verify` and `complete` (caught by staleness check)
