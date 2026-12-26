---
title: Multi-repository evidence and path-filtered CI
audience: maintainer
---

# Multi-repository evidence and path-filtered CI

## Summary

CLEO's evidence model already has two useful building blocks: repository-qualified `pr:`/`ci:` atoms and `evidence.repositories` declarations. The merge sweep, change-set discovery, review automation, and generated shell commands don't share them. They still reduce a project to one execution root and a pull request to an unqualified number.

The Roblox hub exposes three failures from that gap. Nested-repository PRs are invisible to the sweep, docs-only PRs are refused because their path-filtered workflow never starts, and `done --plan` can emit commands that enter a raw git worktree where the hub's task store can't resolve. The recommended fix is one repository registry, one repository-qualified PR reference, one task-bound command context, and an always-running CI scope gate that records an explicit `not-applicable` verdict for changes that need no test or QA job.

The small fixes restore closure without changing evidence policy for code. The 100x design replaces per-task repository probing and repeated PR/CI resolution with event-driven, content-addressed evidence-scope manifests shared by every gate reader.

## Question

How can one CLEO project close tasks across explicitly declared repositories and path-filtered CI while preserving repository identity, independent review, evidence safety, and commands that run from any worker checkout?

## Measured reproductions

Measurements used installed CLEO `2026.12.13` through `/Users/keatonhoskins/.local/share/mise/shims/cleo`. All hub operations were reads or dry runs. The hub is `kryptobaseddev/roblox-studio-games`; its only current direct-child checkout is `ohio-extraction`, whose origin is `kryptobaseddev/ohio-extraction`.

- The field report names 33 nested-repository tasks left pending. The current hub has 70 pending tasks, but its present notes don't preserve a clean count of that historical group, so 33 remains a field-report baseline rather than a new measurement.
- `cleo done --from-merge 275 --dry-run` from the hub returned `swept: true`, no PRs, and `gh could not read the PR` in 2.055 seconds. PR #275 exists in `ohio-extraction`, not the hub remote.
- The same dry run with `CLEO_EVIDENCE_GIT_ROOT=<hub>/ohio-extraction` returned `swept: false` in 1.387 seconds: `gh targets kryptobaseddev/ohio-extraction, not this store's repository kryptobaseddev/roblox-studio-games`. The current same-origin guard therefore also blocks the former per-invocation workaround on the sweep path.
- Hub T129 and T179 are still pending. Their notes name merged docs-only PRs #224 and #226 and say no CI check ran. With the nested evidence root, `cleo done T129 --plan --pr 224` took 5.795 seconds and T179 took 5.950 seconds. Both found the correct merged PR, then returned `pr-unverified`: required `check` was `NOT FOUND` on both the PR head and merge commit, with `(none)` workflows run.
- With the nested evidence root, T215's plan resolved its execution root to `/Users/keatonhoskins/orca/workspaces/ohio-extraction/bream` with `rootSource: task-worktree`. Running the plan from that directory as the emitted commands do failed in 0.605 seconds with exit 4, `E_CLEO_NOT_FOUND`.
- The same T215 plan from `bream` with `CLEO_PROJECT_ROOT=<hub>` and `CLEO_EVIDENCE_GIT_ROOT=<hub>/ohio-extraction` succeeded and retained `bream` as its execution root. This proves the two roots must travel together: the hub owns the store, while the raw worktree owns the code.

## Findings

### One execution root is selected before the sweep knows which task or PR it is judging

`packages/core/src/tasks/merge-close.ts:2273-2282` calls `resolveEvidenceExecutionRoot(storeRoot)` once, then requires the selected checkout's GitHub target to equal the store root's origin. Targeted and discovered PRs are read only from that root at `packages/core/src/tasks/merge-close.ts:2301-2310`; the same root is passed into merged-PR processing at `packages/core/src/tasks/merge-close.ts:2366-2378`.

The guard is intentional cross-project protection, but its allowlist contains only the store's primary origin. `ghEnv` also removes `GH_REPO` and `GH_HOST` at `packages/core/src/tasks/merge-close.ts:1761-1765`, so an ambient repository can't provide an alternate route. `repoTargets` implements the primary-origin comparison at `packages/core/src/tasks/merge-close.ts:2991-3024`.

Even after a PR is read, `MergeCloseDeps.record` and `complete` receive only a number at `packages/core/src/tasks/merge-close.ts:2767-2808`. Their downstream planner resolves a root again instead of receiving the PR's repository. Sweep waiting state is keyed by PR number at `packages/core/src/tasks/merge-close.ts:2297-2339` and `packages/core/src/tasks/merge-close.ts:2403-2439`. Two declared repositories with PR #87 would share waiting and refresh identity.

### Repository-qualified evidence checks identity but doesn't route to that repository

`packages/core/src/tasks/evidence.ts:578-607` resolves the execution root before inspecting `pr:<owner>/<repo>#<n>` or `ci:<owner>/<repo>#<n>`. A selector that differs from that root's origin is refused and the operator is told to set `CLEO_EVIDENCE_GIT_ROOT`. The selector prevents a false cross-repository cache hit; it doesn't select the named repository.

The root resolver's evidence hints contain commit SHAs only at `packages/core/src/tasks/evidence.ts:578-585`. Its nested-repository disambiguation at `packages/core/src/tasks/evidence.ts:2044-2062` can choose a single child or a child containing a SHA. A PR number carries no equivalent hint, and a project with several children stays at the non-git store root.

The per-repository PR cache is the right identity model. `packages/core/src/release/pr-evidence.ts:151-169` keys it by origin or canonical path, and `packages/core/src/release/pr-evidence.ts:201-220` passes `--repo` explicitly to `gh`. The missing piece is propagation of that identity through task, review, and merge operations.

### `pr:` rejects a docs-only PR before `ci:` can judge its gates

`evaluateRollup` accepts an observed `SKIPPED` check at `packages/core/src/release/pr-evidence.ts:1287-1292`, but an absent required name takes the missing path at `packages/core/src/release/pr-evidence.ts:1325-1355`. `resolvePrEvidenceAtom` evaluates required checks before returning the PR and retries them on the merge commit at `packages/core/src/release/pr-evidence.ts:1631-1688`. A workflow skipped by top-level `paths-ignore` produces no check in either place, so even `implemented` can't be derived.

`ci:` has a second missing-check refusal. A zero-required set is deliberately vacuous at `packages/core/src/release/ci-evidence.ts:3996-4007`; `evaluateMergeCommitChecks` reports absent names at `packages/core/src/release/ci-evidence.ts:949-951`. Those are sound defaults because absence doesn't explain itself.

The existing docs-only handling is narrower than the field failure. `docsOnlyDiff` isn't computed until `packages/core/src/release/ci-evidence.ts:4148`, after required checks have been fetched and initially judged. It removes job-level requirements and permits honest job skips, but it can't rescue a missing aggregate check. Existing tests at `packages/core/src/release/__tests__/ci-evidence.test.ts:1218-1269` cover an observed skipped job, not a workflow that never started.

The Roblox workflow explains the empty rollup: `/Users/keatonhoskins/projects/roblox-studio-games/ohio-extraction/.github/workflows/ci.yml:8-15` applies `paths-ignore: ["**/*.md", "docs/**"]` to both push and pull-request events. This is exactly the configuration GitHub documents as leaving required checks pending.

### Generated commands carry the code root but drop the store root

`resolveEvidenceTree` deliberately discovers a raw git worktree whose branch names the task at `packages/core/src/tasks/evidence-tree.ts:64-79`, and returns that tree at `packages/core/src/tasks/evidence-tree.ts:147-157`. That is correct for running tools.

The planner then turns the code root into a shell prefix. The `run-from-worktree` blocker uses `cd <executionRoot> && cleo done ...` at `packages/core/src/tasks/done-plan.ts:403-410`. Gate commands use the same prefix whenever `rootSource === 'task-worktree'` at `packages/core/src/tasks/done-plan.ts:1669-1717`.

Project discovery follows the gitlink back to the raw worktree's main repository at `packages/core/src/project-scope.ts:637-643`. For an Orca worktree of `ohio-extraction`, that main repository isn't the CLEO hub. `cd` alone therefore discards the store root that the original invocation knew.

## Same-class inventory

The following inventory covers production call sites in the evidence, PR automation, merge, review, and generated-command paths. Tests and documentation examples are excluded.

### Repository identity and root selection

1. **Merged-PR discovery and targeted refresh:** `packages/core/src/tasks/merge-close.ts:2273-2282`, `2301-2310`, and `2336-2338` use one root and unqualified PR numbers.
2. **Merged-PR application and open-PR status checks:** `packages/core/src/tasks/merge-close.ts:2366-2388` passes the same root into every PR operation.
3. **Sweep recording and completion:** `packages/core/src/tasks/merge-close.ts:2767-2808` drops repository identity before invoking done/complete.
4. **Sweep state:** `packages/core/src/tasks/merge-close.ts:2297-2339` and `2403-2439` key waiting entries and retry lookups by number. The public result, receipt, and option contracts also carry bare numbers at `packages/contracts/src/merge-close.ts:34-39`, `84-89`, `177-183`, `229-231`, `296-300`, `331-370`, and `376-390`.
5. **Atom routing:** `packages/core/src/tasks/evidence.ts:578-607` treats a repository selector as an assertion about the current root, not a route.
6. **Change-set and own-work discovery:** `packages/core/src/tasks/change-set.ts:1667-1687` and `1945-1961` select one root before branch, commit, and merged-PR searches.
7. **Merge train:** `packages/core/src/tasks/merge-train.ts:1041-1046` constructs GitHub access for one root; `1102-1104` calls closure with an unqualified number.
8. **Reviewer dispatch:** `packages/core/src/tasks/review-dispatch.ts:531-558` lists open PRs and reads files from one root.
9. **Review packets, requests, verdicts, and carried verdicts:** `packages/core/src/tasks/review-verdict.ts:323-335`, `398-454`, `591-633`, `1209-1218`, and `1302-1353` use bare numbers for GitHub access and stored-row selection. `packages/core/src/tasks/review-request.ts:26-32`, `150-178`, `197-216`, and `269-335` does the same. Public contracts have no repository field at `packages/contracts/src/review-verdict.ts:28-32`, `69-73`, `99-103`, `229-265`, and `344-385`.
10. **Resume-time migration discovery:** `packages/core/src/sessions/resume-merge-order.ts:259-294` lists open PRs from one supplied checkout. It needs an explicit repository context if resume spans declared repositories.
11. **BRAIN evidence links:** `packages/core/src/memory/evidence-graph-links.ts:383-395` creates a multi-repository resolver but chooses one execution root from the first SHA for every file atom. A multi-PR evidence write spanning repositories can therefore assign later files to the first PR's tree.
12. **Descendant CI revalidation:** `packages/core/src/tasks/evidence.ts:5261-5274` rediscovers a root from the merge SHA instead of using the atom's persisted `repo`. Child-SHA discovery helps direct children, but declared external repositories and forked histories remain ambiguous.

Two existing implementations are references for the fix rather than defects: declared repository parsing and validation live at `packages/core/src/tasks/evidence-tree.ts:160-226`, and NEXUS already expands commits across explicit source roots at `packages/core/src/nexus/task-evidence.ts:160-210`.

### Path-filtered CI

1. **PR provenance:** `packages/core/src/release/pr-evidence.ts:1231-1378` distinguishes observed success, skip, failure, pending, and missing, but has no explicit not-applicable result for a path-filtered workflow.
2. **Merged CI:** `packages/core/src/release/ci-evidence.ts:868-955` and `3988-4007` refuse missing or vacuous required checks; `4148-4166` handles documentation only after those decisions.
3. **Sweep retry policy:** `packages/core/src/tasks/merge-close.ts:122-129` retries waiting PRs for up to 14 days. A deterministic no-run configuration can consume that retry budget without making progress unless it gets an explicit scope verdict.

### Commands that assume a project-resolving cwd

1. **Done-plan blockers:** `packages/core/src/tasks/done-plan.ts:303`, `321`, `356-368`, `403-410`, and `821-827` enter an execution root before running CLEO or a tool.
2. **Done-plan gate writes:** `packages/core/src/tasks/done-plan.ts:1669-1717` conditionally prefixes `cd` but never pins `CLEO_PROJECT_ROOT`.
3. **Done execution failures:** `packages/core/src/tasks/done-record.ts:259-292` repeats the same `cd <root> && ...` construction.
4. **Typed-gate merged checkout:** `packages/core/src/tasks/gate-runner.ts:1010-1018` creates and enters a temporary git worktree, then invokes `cleo verify --run` without a store override.
5. **Typed-gate reverify and rebind remedies:** `packages/core/src/tasks/gate-runner.ts:1022-1040` and `1564-1584` emit `cd <tree> && cleo verify` without the store root.
6. **Merge-close fallback remedies:** `packages/core/src/tasks/merge-close.ts:1187-1192` emits `cleo verify` and `cleo complete` with no execution or store context, so the result depends on where the recipient runs them.

The fix should route all of these through one command-context renderer. Adding more hand-built prefixes would preserve the drift.

## External design comparison

- [Android repo's manifest format](https://gerrit.googlesource.com/git-repo/+/HEAD/docs/manifest-format.md) declares each project's unique name, local `path`, remote, and revision in a version-controlled manifest. CLEO should treat repository declarations as durable project configuration, not infer trust from whatever nested clones happen to exist.
- [GitHub CLI's `gh pr view`](https://cli.github.com/manual/gh_pr_view) provides `--repo [HOST/]OWNER/REPO`. CLEO already uses this correctly in PR evidence. The same explicit identity should survive across cache keys, review records, sweep cursors, and completion.
- [GitHub's workflow-skip documentation](https://docs.github.com/actions/managing-workflow-runs/skipping-workflow-runs) says path-filtered required checks remain pending and block merging. CLEO shouldn't translate an empty rollup into success. A workflow that always runs must make the scope decision and publish a check result.
- [Buildkite dynamic pipelines](https://buildkite.com/docs/pipelines/configure/dynamic-pipelines) start with a generator job, validate and upload only the needed steps, and recommend capturing the generated definition as an artifact. The important pattern is a bootstrap scope decision plus an auditable generated graph, including an empty heavy-job graph.
- [Nx affected tasks](https://nx.dev/features/run-tasks) derives a task graph from changed projects and dependencies. CLEO's evidence scope should similarly name the tasks and gates selected by a diff; an empty affected set is a recorded result, not a missing result.

## Recommendations

### Reuse one repository and PR identity contract

Extend the existing `evidence.repositories` entries rather than adding a parallel `evidence.repos` map. Keep `name`, `path`, and `purpose`; derive the canonical remote from `origin` and optionally pin an expected `remote` to detect a moved or replaced checkout. The declaration is the trust boundary that lets the T14711 same-origin guard admit a nested repository.

Introduce a contracts-level `PrRef`:

```typescript
interface PrRef {
  host: string;
  owner: string;
  repo: string;
  number: number;
}
```

Use a canonical string such as `github.com/owner/repo#123` at CLI and storage boundaries. Preserve today's bare `pr:123` and `ci:123` syntax for the primary repository. A non-primary atom should render its existing `pr:owner/repo#123` form.

Pass `PrRef` and its resolved execution root together through PR discovery, done planning, evidence validation, review, completion, and sweep results. Key waiting entries, review requests, verdicts, dispatch rows, refresh logs, and caches by repository plus number. Legacy rows keep their primary-repository meaning.

### Make task-to-repository mapping explicit and optional

Enumerate every declared repository during an unscoped sweep. A PR's `Closes:`/`Refs:` lines map to tasks in the shared store only after the repository is admitted by the registry and `storeRepoMismatch` approves the checkout.

For automatic task-first discovery, use the narrowest available binding:

1. an explicit task repository name;
2. the repository whose declared path contains the task's declared files;
3. an inherited binding from a game or product epic;
4. a search of all declared repositories, refusing ambiguous candidates rather than guessing.

An explicit binding can be a task metadata field in the 100x version. The small fix doesn't need a task-table migration: repository enumeration plus qualified PR references closes the reported sweep gap.

### Pin both roots in every emitted command

Create one internal command context containing `storeRoot`, `executionRoot`, and the optional repository declaration. Process-based execution should pass these as structured `cwd` and environment values. Shell output should render:

```bash
cd <executionRoot> && CLEO_PROJECT_ROOT=<storeRoot> CLEO_EVIDENCE_GIT_ROOT=<executionRoot> cleo <verb> ...
```

`CLEO_EVIDENCE_GIT_ROOT` is needed when a later invocation would otherwise rediscover the store's primary checkout. A linked worktree is a valid declared tree under the existing resolver. Tool commands retain the execution-root `cd`; read-only CLEO commands can use the environment without changing directory.

Use the helper for done-plan blockers and gate commands, done-record failures, typed-gate remedies, and merge-close fallbacks. Test paths containing spaces and quotes, a CLEO-managed worktree, an external raw git worktree, and invocation from both the hub and the worktree.

### Publish an explicit CI scope verdict

Use an always-running required scope check for each repository. It should diff the PR or push, classify changed paths, select jobs, and emit a machine-readable manifest. For documentation outside code roots, it records tests and QA as `not-applicable` and succeeds without starting heavy jobs. For code, mixed diffs, workflows, scripts, and unknown paths, it selects the required jobs and waits for their results.

The required aggregate check must use `if: always()` and fail on any failed or cancelled required dependency. A scope classifier or upload failure is `unknown` and fails the scope check. A missing check remains missing. Only the pinned scope check's manifest can turn it into `not-applicable`.

The manifest should include repository, PR number, base/head/merge SHAs, workflow definition SHA, changed paths, selected jobs, gate verdicts, and reasons. `pr:` consumes it to judge provenance without requiring a test job for documentation. `ci:` consumes the same manifest for tests and QA, recording the scope-check run ID and manifest SHA in the atom.

The immediate Roblox repair is to remove top-level `paths-ignore` from the required workflow, gate the heavy `check` job on the scope output, and keep an always-running aggregate named `check`. CLEO's own `CI` aggregate and `Detect Changes` job are existing implementation patterns.

## Sequenced implementation plan

### Wave 1: stop generating unusable commands

**Task:** T15244.

Build the shared command-context renderer, then migrate every emitter in the command inventory. Add integration coverage that executes each printed command shape from the hub and from an external raw worktree.

Expected improvement: the measured T215 path changes from exit 4 before planning to a successful plan. A three-gate code task can avoid three independent cwd failures, and every future emitter inherits the correction.

### Wave 2: make docs-only scope a first-class CI result

**Task:** T15241.

Define the scope-manifest contract and `not-applicable` state, then support the pinned always-running aggregate in `pr:` and `ci:`. Supply a reusable workflow template and apply it to the Roblox nested repository as the field validation.

Expected improvement: T129 and T179 can close through the normal sweep. Documentation avoids all heavy test/build minutes while retaining one bounded scope job. Sharing one scope resolution among implemented, tests, and QA removes the current three-way re-derivation, a 3x reduction in evidence resolutions for that PR.

### Wave 3: admit declared nested repositories without weakening cross-project guards

**Task:** T15240.

Extend repository declarations, introduce `PrRef`, and thread it through merge-close, done planning, change-set discovery, PR/CI evidence, caches, waiting state, and the review records needed by closure. Sweep each declared repository with its own cursor and qualified waiting state. Support qualified targeted commands such as `cleo done --from-merge kryptobaseddev/ohio-extraction#275 --dry-run`.

Expected improvement: the field-reported 33 tasks move from manual per-task recovery to automatic closure. For T tasks and R repositories, manual task-first probing is O(T×R); repository-first sweeping is O(R + merged PRs + matched tasks). With 33 tasks in one repository, that removes roughly 33 task-level scans per full recovery pass. Same-number PRs in two repositories must remain independent.

### Wave 4: finish the same identity propagation in adjacent automation

**Task:** T15259.

Extend repository-qualified PR identity to reviewer dispatch, merge train, resume-time migration discovery, BRAIN links, and descendant CI revalidation.

Expected improvement: nested PRs gain the same independent-review and merge automation as primary PRs, and no same-number review verdict can leak across repositories. Repository-first dispatch remains O(R + open PRs), rather than one manual pass per task.

### Wave 5: replace polling and repeated derivation with event-driven scope receipts

**Task:** T15260.

Implement the 100x architecture.

- Consume PR, check-run, push, and merge events for declared repositories; retain polling as reconciliation.
- Compute one evidence-scope manifest per `(repository, PR, head SHA)` and one landed manifest per merge SHA.
- Index task bindings by repository, declared path, explicit repository, and parent inheritance.
- Cache validated manifests by content hash and reuse them in done, verify, complete, review, train, and sweep.
- Record sweep lag, manifest reuse, GitHub calls per closed task, docs CI minutes, unknown verdicts, and generated-command success.
- Reconcile from event cursors so a missed webhook can't become a silent permanent skip.

Expected improvement is workload-dependent. Let T be open tasks, R declared repositories, and M changed PRs. Today's manual recovery model can probe T×R task/repository pairs and resolve PR/CI state separately for three gates. The event model performs O(M + affected criteria) indexed updates and reuses one scope result across all gates.

For illustration, T=100, R=13, and M=20 gives 1,300 potential task/repository probes. Twenty PR scope computations plus one indexed update for each of 20 tasks is 40 primary operations; sharing the scope result across three gates gives an modeled 1,300×3 / 40 = 97.5x reduction. This is a capacity model, not a measured latency claim. The rollout target is at least 100x fewer operator recovery steps and at least 95% fewer repeated PR/CI reads on the event-driven path, with correctness gates unchanged.

## Evidence safety invariants

- Missing, failed, cancelled, pending, or unreadable checks never mean `not-applicable`.
- Only a successful, app/workflow-pinned scope check can issue that verdict, and its manifest must bind the exact diff and workflow definition.
- A mixed docs/code diff follows code rules. Markdown under runtime template or code roots remains code.
- Undeclared repositories and checkouts belonging to another CLEO project remain refused.
- PR numbers are unique only within a repository; every persisted automation record must include repository identity.
- Workflow-editing PRs keep the default-branch push-only trust rule.
- A dry run records no scope receipt, review carry, task mutation, or sweep cursor.
- Code tasks keep their required job-level evidence. Documentation scope doesn't waive a red or missing code check.

## Owner decisions and options

These decisions don't block the recommended implementation order; each has a default for the synthesis task.

### How should docs-only not-applicable evidence be produced?

- **Always-running scope gate (recommended):** a pinned check emits an auditable manifest. It adds a small CI job and keeps absence fail-closed.
- **Parse workflow filters in CLEO:** no project workflow change, but CLEO must reproduce GitHub's event and glob semantics and still distinguish outage from filtering.
- **Project-configured documentation waiver:** the least implementation work, but it weakens the current missing-check protection and isn't recommended.

### How should nested repositories be admitted?

- **Extend `evidence.repositories` (recommended):** explicit, versioned declarations reuse the current typed-gate registry and give the sweep a trust allowlist.
- **Auto-discover every nested checkout:** zero setup, but temporary clones and unrelated projects enter the trust boundary and discovery cost grows with the filesystem.
- **Keep one `evidence.gitRoot` per invocation:** small surface area, but the sweep remains single-repository and the current guard blocks the workaround.

### How should a task bind to a repository?

- **Explicit binding with path and parent inference (recommended):** explicit tasks are unambiguous, while declared files and product epics remove repeated setup.
- **Declared-file paths only:** no task schema addition, but measurement, research, and cross-repository tasks often have no file list.
- **Search every repository every time:** no task metadata, but same-number PRs and similarly named branches increase cost and ambiguity.

## Sources

- Roblox hub tasks T129, T179, and T215, read 2026-12-20 with CLEO 2026.12.13; dry-run measurements quoted above.
- CLEO source files cited inline at their current `task/T15247` lines.
- [Android repo manifest format](https://gerrit.googlesource.com/git-repo/+/HEAD/docs/manifest-format.md).
- [GitHub CLI PR view contract](https://cli.github.com/manual/gh_pr_view).
- [GitHub workflow-skip behavior](https://docs.github.com/actions/managing-workflow-runs/skipping-workflow-runs).
- [Buildkite dynamic pipelines](https://buildkite.com/docs/pipelines/configure/dynamic-pipelines).
- [Nx affected task graphs](https://nx.dev/features/run-tasks).

## Linked tasks

- Epic: T15238
- Investigation: T15247
- Nested repositories: T15240
- Docs-only CI: T15241
- Generated command paths: T15244
- Adjacent PR automation: T15259
- Event-driven evidence scope: T15260
- Cross-investigation synthesis: T15249
