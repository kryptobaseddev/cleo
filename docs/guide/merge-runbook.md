---
covers:
  - .github/workflows/release-prepare.yml
  - packages/core/src/release/preflight-skip.ts
---
# Merge Runbook

> **Owner:** Saga T10431 · **Tasks:** T13480, T14101, T14122, T14143

How a PR reaches `main` in this repository, how a merged PR closes its tasks,
and how the release bump-PR is merged. There is **no GitHub Merge Queue**: this
is a personal-account repository, where GraphQL `repository.mergeQueue` is
`null` (T13480 · #1268). `ci.yml` and a few other workflows still declare
`merge_group:`; nothing fires it.

---

## How a PR merges

1. **Branch.** Work on `feat/T####-<slug>` or `task/T####-<slug>` (agents: in
   their CLEO worktree). Never push to `main`.
2. **Open a ready PR to `main`.** Its body names the tasks it delivers, one
   line per task (ADR-099):
   - `Closes: T#### AC1,AC2` completes the task once the merged PRs that name
     it cover every criterion.
   - `Refs: T#### AC1` binds those criteria and leaves the task open (partial
     delivery). A bare `Refs: T####` with no criteria is malformed.

   `pr-task-lines.yml` flags a PR whose body names no task or whose lines are
   malformed. It is a flag, not a merge gate (exempt: `release/*`, bot authors,
   the `no-task` label).
3. **Required checks.** Branch protection on `main` requires `CI` and
   `Contracts Dep Lint`, with `strict: false` (owner decision D11250, T14589).
   `Contracts Dep Lint` runs on every CI run (the `contracts-dep-lint` job in
   `ci.yml` has no `if:` or `needs:`), so requiring it cannot strand a PR. A PR
   merges once both checks are green on its own head, without re-running after
   every other merge. Main-push CI catches a
   break that only the combination of two PRs causes. Setup commands:
   [`branch-protection-setup.md`](./branch-protection-setup.md).
4. **Independent review.** A reviewer who is not an author of the task records
   a verdict per criterion on the PR's current head:

   ```bash
   cleo review packet <pr> --task T####            # the diff and criteria, PR prose withheld
   cleo review verdict <pr> --task T#### --ac AC1 --met --reason "..." --packet <packetSha256>
   cleo review check <pr> --task T####             # exits 1 while any criterion lacks a met verdict
   ```

   A new push moves the head, and verdicts on the old head no longer count.
5. **Pre-merge status.** The store owner's sweep sets the `cleo/merge-close`
   commit status on each open PR's head: green when every named criterion is
   known and has a met verdict on that head (and, for `Closes:`, every
   criterion is bound), otherwise red with the reason (for example
   `T#### AC4: no verdict on head <sha>`). It is not a required check; it shows
   before merge whether the merge will close anything. Check the same thing
   locally with `cleo done --from-merge <pr> --dry-run`.
6. **Merge** serially once `CI` and `Contracts Dep Lint` are green on the PR
   head. A repo admin can merge without them (`enforce_admins: false`,
   T12152): that is the owner's escape hatch, used for the release bump-PR below and otherwise only as an audited
   break-glass step (log it in `.cleo/audit/force-bypass.jsonl` with PR,
   reason, operator and time).

## Which checks run on each event

For code changes, `ci.yml` uses `scripts/ci-platform-matrix.mjs` to select
Node versions separately for `Type Check` and `Unit Tests`. The CI floor is
Node 24.16.0. Each Linux version runs eight shards.

| Event | Type Check | Linux unit tests | macOS unit tests in the same workflow |
|---|---|---|---|
| Ready `pull_request` to `main` | Floor | Floor, affected projects with a full-suite fallback | Four floor shards for the `macos` label or a Darwin-specific change |
| `push` to `main` | Floor and 26 | Floor, full suite | None |
| `merge_group` (if enabled) | Floor and 26 | Floor and 26, full suite | Eight floor shards |
| Nightly `schedule` (07:17 UTC) or full `workflow_dispatch` | Floor and 26 | Floor and 26, full suite | None |
| Release preflight in `release-prepare.yml` | Node 24 | Node 26 always, plus Node 24 unless reused | None |

For older runs, look for the `test-nodes` output in `release-prepare.yml`
(T15792). On revisions without it, main pushes also ran Node 26 unit tests
and release preflight ran only the Node 24 shards unless it reused them.

Draft PRs skip the heavy CI jobs until marked ready. Path filters can skip
code checks, and a version-only bump can skip unit tests. Nightly CI forces
the full Linux run. The macOS build and `Build & Verify` use the same OS selection as
`Unit Tests` in `ci.yml`. CI adds the `macos` label and runs the macOS jobs
immediately for a Darwin-specific change. After adding the label manually,
rerun CI or push a commit.

**Release Readiness** runs separately in `release-readiness.yml` on
`pull_request` and `merge_group` targeting `main`. It builds on Ubuntu and
runs `cleo doctor release-readiness`. The required `CI` check includes
`Changeset Lint` independently. A push to `main` or a release dispatch does
not trigger Release Readiness.

**macOS on a PR.** A PR that runs macOS runs there the build, the cold build
and, in two shards, the test files with Mac-specific code, the test files it
changes and those that import a changed Mac-specific module. For the full suite
on a branch, use `gh workflow run macos-main.yml --ref <branch>`.

**macOS on main.** `macos-main.yml` builds and runs the full suite in ten
shards once a night at 07:41 UTC. A push to `main` does not start this workflow.
CI starts it on a joint (`train/`) branch once its Linux tests are green, unless a
green run already speaks for that commit; a newer push replaces it. A candidate tag
starts it too. The shards use all five Macs, or three when another job waits for one at the end of the build. A stable
release needs a green run not older than 24 hours, on `main`, the tag or a merged
joint branch, with no Mac-relevant change in `packages/` or `crates/` after it; `release.yml` starts one on the release tag when there is none and
publishes only after it is green; its log and `cleo release cut` name the run and
its state. Jobs that only a machine or the network failed run once more by
themselves. To save that wait, start it right after the last merge:
`gh workflow run macos-main.yml --ref main`. A run on a commit newer than
the release does not count. When the run is red by chance, run its failed jobs
again (`gh run rerun <id> --failed`), then those of the release run. When it
needs a fix, that version cannot be released: merge the fix and cut the next
one. A failure on `main` opens or updates the `macos-regression` issue.
PR merges do not wait for this check.

A release comes before this run. While its builds wait for a Mac, `release.yml`
stops a full run and continues it after the builds; the green shards stay. A
full run that starts during those builds waits for them.

**macOS at release.** After opening the bump PR, `release-prepare.yml`
dispatches `worktree-napi-prebuild.yml` on the release branch alongside CI.
A cache miss builds the native addon for Darwin ARM64 on macOS. Before
tagging, run `node scripts/release-mac-smoke.mjs` on the owner's Mac to
check the release commit against copies of real stores.

**A failed run on main ends itself (T16270).** Main runs one CI run at a time. When a required job
fails, the run stops, so the next commit starts. The first failed unit shard stops the other shards;
any other required job is handled by `Stop a failed main run`, which starts when its group of jobs has
finished and force-cancels the run. Such a run ends as `cancelled` with the failed job visible in it.
Joint (`train/`), release (`release/`), nightly and rerun runs finish in full, so rerun it (`gh run rerun <id>`) to see every failure.

**A pull request on its own takes fewer runners (T16399).** Its Linux unit shards run four at a time, and
the first failed one stops the others. Joint branches, main and releases have no such limit. CI knows a joint
branch only by its name, so name it `train/…`; under any other name it runs as a single PR. Keep a PR
that will land in a joint branch a draft: marking it ready runs the full suite a second time.

**Main and release jobs wait in the same line as PR jobs.** GitHub has no job priority: every
standard runner, `ubuntu-slim` included, counts against one limit for the account (20 jobs on the
Free plan, 40 on Pro, 5 of them macOS). Each `needs:` hop joins that line again, so the cheapest way
around is fewer hops at the end of a run. That is why `CI` does not wait for `Flaky Test Quarantine`:
run 52374835540 queued for the two one after the other, 5.8 of its 32.6 minutes. Beyond that, only a
larger plan or larger runners (both paid) help.

## How a merged PR closes its tasks (merge sweep, T14101)

- On merge, `merge-close.yml` runs `cleo done --from-merge <pr> --receipt
  --comment`: it judges the PR without a task store and posts a receipt comment
  (the tasks named, and whether the required checks were green on the exact
  head). CI never writes to a task store.
- The store owner's machine applies the receipt (`sweepMergedClosures` in
  `packages/core/src/tasks/merge-close.ts`): from the daemon loop, lazily from
  `cleo briefing`, `next`, `current`, `show` and `release`, or by hand with
  `cleo done --from-merge <pr>` (or `all`). It re-derives everything from `gh`
  and records through the same path as `cleo done --pr`, so `pr:`, `ci:` and
  reviewer-bound `satisfies:` evidence land without an agent step.
- Each applied line writes one `merge_close` audit row keyed by PR, merge
  commit and task, so a rerun records nothing twice. A PR merged with red `CI`,
  no task lines, malformed lines or missing verdicts closes nothing, and its
  receipt says why.
- Each recorded verdict asks for a refresh of its PR's status. One refresh per PR waits
  for a running sweep, at most 5 minutes, and covers every verdict recorded until it gets
  its turn. When GitHub's request limit is used up, a sweep ends at once and names the
  reset time in `.cleo/logs/merge-close-refresh.jsonl`; the next sweep after it refreshes
  the status.

### Let CI prove typed test gates

With `evidence.ciSatisfies` on, the sweep accepts a typed `test` gate when CI
on `main` recorded its test files as passed, so nobody runs them again. This
works in any project whose CI uploads per-file results; here `ci.yml` does it.
Elsewhere, add one step to the job that runs the tests:

```yaml
- run: pnpm -r exec vitest run --reporter=default --reporter=json --outputFile.json=vitest-results.json
- name: Per-file test results
  shell: node {0}
  run: |
    const fs = require('node:fs'), path = require('node:path'), results = {};
    for (const f of fs.globSync('{apps,packages}/*/vitest-results.json'))
      for (const t of JSON.parse(fs.readFileSync(f, 'utf8')).testResults) {
        const n = (s) => t.assertionResults.filter((a) => a.status === s).length;
        results[path.relative('', t.name)] = { status: t.status, passed: n('passed'), failed: n('failed') };
      }
    fs.writeFileSync('test-timings.json', JSON.stringify({ job: 'Tests', results }));
- uses: actions/upload-artifact@v4
  with:
    name: test-timings-unit
    path: test-timings.json
    retention-days: 30
```

- `job` is the job's exact name as the PR shows it. The artifact name starts
  with `test-timings-`; paths in `results` start at the repository root.
- The same job must be named in `.cleo/project-context.json`:
  `{"evidence": {"ciSatisfies": true, "ciChecks": {"jobs": {"tests": ["Tests"]}}}}`.
- The workflow must run on every push to `main`.
- Without `job`, the artifact name `test-timings-<os>-<node>-<shard>` stands
  for the job whose name ends in `(<os>, shard <n>)`, as in this repository.

The gate must run whole files: `pnpm [--filter <package> | --dir <dir>] exec
vitest run <test files>`. CI cannot prove a gate with `-t`, `--config`,
`--project`, a line filter (`a.test.ts:12`) or `env`; `cleo req add` and
`cleo req replace` warn about one.

A merge commit whose run kept no results, for example one from before the step
existed, is judged by the newest of the last three `main` commits that kept
some. That commit contains the merge, and the receipt names it. A test file that
is missing, skipped or failed there proves nothing. Neither does one that
changed since the merge, until a reviewer who is not an author confirms that
the newer test still covers the criterion:

```bash
cleo review packet <pr> --task T####
cleo review verdict <pr> --task T#### --ac AC2 --met --reason "..." --packet <packetSha256> \
  --commit <main commit> --files packages/core/src/x.test.ts
```

The waiting reason prints this command with the commit and files. Nobody who
changed the file since the PR's base can accept it. The verdict
counts until the file changes again on `main`. No proof comes from a later
commit with a red test job or with results that could not be read, and no older
commit is asked in its place; then run the gate once with the command the sweep
prints. When a gate is not proven, the waiting reason names what is missing.

---

## The bump-PR opens with zero checks (T12094 — fixed)

**Symptom.** `release-prepare` completes, the bump-PR exists, and it has *no*
checks at all. Branch protection on `main` requires the `CI` and
`Contracts Dep Lint` contexts, so the PR
can never become mergeable and `cleo release pr-status` reports nothing to poll.

**Cause.** GitHub deliberately does not trigger workflows for events caused by
`GITHUB_TOKEN` — a guard against recursive runs. `release-prepare` pushes the
release branch and runs `gh pr create` with exactly that token, so neither the
`push` nor the `pull_request` event starts anything. v2026.8.3 and v2026.8.4 both
needed a human to push a throwaway commit to the branch purely to wake CI up.

**Fix.** `ci.yml` gained a `workflow_dispatch` trigger, and `release-prepare` now
dispatches it for the release branch immediately after opening the PR:

```yaml
- name: Trigger CI for the bump-PR
  run: gh workflow run ci.yml --ref "$BRANCH"
```

An explicit dispatch is exempt from the recursion guard. The resulting check runs
attach to the branch-tip SHA — which *is* the PR head commit — so branch
protection is satisfied without human intervention.

One subtlety worth keeping in mind if you edit `ci.yml`: `dorny/paths-filter`
infers its comparison point from the event (base branch for `pull_request`).
A push to main names the newest earlier main commit whose own run was green, so
a job that failed on one commit runs again on the next (T16071). For `workflow_dispatch` and `merge_group`, the
filter uses the default branch as its explicit `base`. Without it
every path filter reports `false`, every job skips, and the aggregate `CI` job
passes **vacuously** — a green check that tested nothing.

**If it still opens with no checks**, dispatch by hand and file a follow-up:

```bash
gh workflow run ci.yml --ref release/v2026.X.Y
```

## Merging the bump-PR: admin-merge once its dispatched CI is green (approved)

**Why a human step remains.** There is no GitHub App for this repository, so
every event on the bump-PR is `GITHUB_TOKEN`-created. Its `pull_request` runs
come back `action_required` (queued pending approval) and never run on their
own. The `CI` check that DOES run is the `workflow_dispatch` run that
`release-prepare` starts on the release branch (see above); its check runs
attach to the PR head SHA. Waiting for the `pull_request` runs, or approving
them one by one, adds nothing that run has not already proven.

**The dispatched run is the reduced, version-only run (T13141).** The bump
commit changes only `"version"` lines in `package.json` files (and, when
present, `CHANGELOG.md` and `.changeset/` moves). The `changes` job runs
`scripts/ci-detect-version-only.mjs` on a `workflow_dispatch` run of a
`release/v*` branch too, diffing the branch against its merge-base with
`main`. When the diff has that shape, `version_only` is `true`. Unit tests,
builds, the packed artifact, install tests and the other heavy jobs then skip,
while lint, typecheck and the separate Lockfile Check workflow still run, so
the run takes minutes instead of ~22. Any other change on the branch, or a
failed fetch or merge-base, runs the full suite. To see which one ran, open the
run's `Detect Changes` job: the detector prints its verdict and the reason.

**Procedure (the orchestrator runs this, not the release workflow):**

```bash
PR=$(gh pr list --head release/v2026.X.Y --json number --jq '.[0].number')
HEAD=$(gh pr view "$PR" --json headRefOid --jq .headRefOid)

# The dispatched CI run for EXACTLY the PR head SHA must be completed + success.
gh run list --workflow ci.yml --branch release/v2026.X.Y --event workflow_dispatch \
  --json headSha,status,conclusion,url --jq ".[] | select(.headSha == \"$HEAD\")"

# Only then:
gh pr merge "$PR" --admin --merge
```

Rules:

- Merge only when the dispatched `CI` run for the **current** head SHA is
  `completed` / `success`. That holds for the reduced version-only run exactly
  as for a full run: the `CI` aggregate is green only when every job that ran
  succeeded. A green run for an earlier head does not count; if the branch
  moved, re-dispatch (`gh workflow run ci.yml --ref release/v2026.X.Y`) and
  wait.
- `--merge` (a merge commit), not squash: the tag is cut from `main` after the
  merge and must contain the bump commit as prepared.
- This is the ONE sanctioned use of `--admin` (owner-approved; `enforce_admins: false` is the intended escape hatch,
  T12152). Record it in `.cleo/audit/force-bypass.jsonl` like any other bypass,
  with reason `release bump-PR: dispatched CI green on <sha>`.
- `cleo release open` does not watch or merge the bump-PR (it dispatches
  `release-prepare` and returns). `scripts/release-run.mjs` automates this
  procedure end to end (T13825, next section).

## One release PR, scripted (T13825)

```bash
node scripts/release-run.mjs v2026.X.Y --epic T#### --notes-review review.json            # dry run
node scripts/release-run.mjs v2026.X.Y --epic T#### --notes-review review.json --execute
```

It runs these steps in order:

1. `cleo release plan`.
2. It checks the independent notes review. `review.json` is
   `{"reviewer", "notesSha256", "approved": true}`, written by someone other
   than `--operator` (default `git config user.name`) for the plan's exact
   `meta.releaseNotes`. Without it the run stops with exit 3 and prints the
   hash to review.
3. It creates `release/plan-<v>`: one commit on main's HEAD holding the plan and
   CHANGELOG.md, made through the GitHub API, so nothing is pushed to main.
4. `cleo release open <v> --ref release/plan-<v>`. release-prepare cuts
   `release/<v>` from the plan branch, so the bump PR carries the plan and the
   bump. There is no separate plan PR.
5. It waits for release-prepare, then for the dispatched `CI` run on the bump
   PR's exact head.
6. It asserts the PR is version-only against its merge-base
   (`ci-detect-version-only.mjs`, which accepts the plan file, T13824).
7. It merges with `gh pr merge --admin --merge --match-head-commit <head>` and
   appends the `.cleo/audit/force-bypass.jsonl` line.
8. It runs `git tag -a` on the merge commit and pushes the tag.

Preflight skips carry over to the plan branch only when it adds release-plan
files alone (`retargetPreflightSkips`). The workflow re-verifies the reused run
(T13823). A re-run resumes from the first step not yet done.

## Preflight test skips and native binary reuse

Two mechanisms keep the release off the slow path when nothing new would be
learned. Both are recorded where an operator can see them.

- **Preflight test skips.** `skip-tests=true` reuses only the Linux Node 24
  shards. Release preflight still runs all eight Node 26 shards, lint,
  typecheck and build. A green `Type Check (Node 26)` on a main push
  provides no unit test results for Node 26.

  `cleo release open` looks for a successful `ci.yml` push to `main` where
  every Linux `Unit Tests` shard ran and passed. A green docs-only run with
  skipped shards cannot supply that evidence. An earlier tested commit
  qualifies only across release-plan changes. The workflow checks that
  `verified-sha` matches the checkout and rechecks `reused-ci-run`, including
  any plan-only diff. If verification fails, all preflight shards run.
  To force them, dispatch `release-prepare.yml` without the skip inputs.

  Check `preflight` in the `cleo release open` result for the requested skip.
  The **Preflight test decision** in the run summary and **Preflight evidence**
  in the bump-PR body list the Node versions tested and link the reused main run,
  if any.
- **Native binary reuse.** cant-napi (8 triples + WASI) and worktree-napi
  (4 triples) are stamped with a native SOURCE hash
  (`node scripts/native-source-hash.mjs cant|worktree`) instead of the commit
  SHA. A verified bundle is cached under that hash (`cant-napi-bundle-v1-<hash>`,
  `worktree-napi-bundle-v1-<hash>`); a release whose native source is unchanged
  restores it and skips the native builds. The publish job recomputes both
  hashes from the tagged commit and refuses any binary that lacks the stamp.
  To force a rebuild, delete the cache entry:
  `gh cache delete cant-napi-bundle-v1-<hash>`.

## Flaky tests: re-run once, file, quarantine (T13145)

Each `ci.yml` unit shard runs vitest through `scripts/ci-flaky-quarantine.mjs`.
Release preflight runs vitest directly.

- When a test fails, its file is re-run once, without `--shard`. If it passes on the re-run, it is a
  **flake**: CI stays green, and the test is listed in the run summary and in the shard's
  `flaky-report-<os>-<node>-<shard>` artifact.
- A test that fails twice blocks. Three other cases block without a re-run:
  - more than 10 files fail (a broad failure, not a flake);
  - vitest reports an error outside any test (an `Unhandled Errors` section or an `Errors` summary
    line), even when another failure is a flake;
  - a crash or heap kill leaves no failing test in the JSON report.
- On `main` (push and nightly), the `Flaky Test Quarantine` job files each confirmed flake as an
  open issue labelled `flaky-quarantine`, or renews the existing issue. **The open issues filed by
  GitHub Actions are the quarantine**; an issue anyone else opens or labels does not count, and
  neither does a bot issue whose body someone else has edited or whose title no longer names the test
  its body state names (the state is what the quarantine reads, and it is editable). While a
  test's issue is open, a failure of it that also fails its re-run does not block CI, and it does not
  renew the quarantine either. A whole-file entry excuses only a whole-file failure.
- On the nightly run, an issue with no confirmed flake for 14 days is closed, and the test blocks
  again. A test that is broken rather than flaky therefore leaves quarantine within 14 days. Close an
  issue by hand once its flake is fixed. Duplicate issues for one test (two main runs filing it at
  once) are closed, keeping the oldest.
- Main's CI (push and nightly) fails while more than 10 tests are quarantined, so the quarantine
  cannot grow without tests being fixed. A pull request only warns about it, so one bad day on main
  does not block every PR.
- If the quarantine cannot be read (a `gh` error), it is treated as empty, so failures block.

## Release candidate gate: candidate first, then latest (T13144, T13181)

A stable release reaches users only after its release candidate has been
installed from npm and checked. Everything runs inside `release.yml`, through
npm trusted publishing (OIDC). There is no npm token, no approval environment
and no dist-tag move anywhere.

For a tag `v2026.X.Y`, the Publish job:

1. publishes every package as `2026.X.Y-rc.ci.<run number>` under the `candidate`
   dist-tag (not `canary`, which an automatic canary can move between a failed run and its re-run), from the tagged commit's build. pnpm pins each @cleocode
   dependency at the candidate's exact version, so the candidate is a coherent
   set;
2. proves the candidate installable from npm: `scripts/execute-payload.mjs`
   checks metadata, tarball and `dist-tags.candidate` for every package (15 minute
   budget);
3. installs `@cleocode/cleo@2026.X.Y-rc.ci.<n>` from npm into a sandbox and runs
   the health checks (`scripts/release-canary-soak.mjs`: coherent @cleocode
   versions, `--version`, `init`, `session start`, a saga and epic write,
   `show`, `find`, `doctor`);
4. only if both pass, publishes `2026.X.Y` under `latest` from the same commit.

Steps 1 to 3 are skipped when a canary already proved this exact commit
(T16253): its `release.yml` run succeeded and left a `canary-soak-<version>`
receipt in which every check passed. The log then says `Release candidate
skipped: <canary>`. `scripts/canary-proof.mjs <sha>` prints that canary, or says
why there is none; anything it cannot read counts as no proof and the full round
runs. The check that the first 17 packages install before `@cleocode/cleo` is
published to `latest` always runs. The release also takes that canary's build
instead of building again: only when its stamp names this commit and a release
build, and the canary's version appears nowhere in it. Versions, CHANGELOG and
every check after the build are done anew.

**Prove a commit before its release.** Tag the main commit you intend to release
as soon as it is on main; there is no need to wait for its CI:

```bash
git push origin <sha>:refs/tags/v2026.X.Y-rc.candidate.1   # X.Y: the next stable version
```

`release.yml` builds that commit, publishes it under `candidate`, runs steps 2 and
3 and keeps the receipt. It creates no GitHub Release. The stable tag on exactly
that commit then skips steps 1 to 3 like after a canary. The candidate says nothing about
CI: the stable run still refuses a commit whose CI on main is not green. Release runs go
one at a time, so a stable tag pushed while the candidate runs waits for it. After a
failed candidate, re-run its failed jobs or go on: without a receipt the stable run does the full round.
Never move a candidate tag to another commit; take the next number. A moved tag counts as no proof.

Steps 2 and 3 are blocking: a failure stops the job before `latest` is touched,
and users keep the previous release. The Post-Deploy and Release Verdict jobs
then verify `2026.X.Y` under `latest` as before. Prereleases (`-beta`, `-dev`)
skip the candidate and publish to their own tags directly.

**Re-runs.** The candidate's number is the run number, so re-running failed
jobs of the same run reuses the same candidate and skips every package already
published. A registry that has not finished propagating the candidate inside
the 15 minute budget (it has happened for `@cleocode/cleo`) fails step 2; re-run
the failed job later and it continues from there. A re-run after `2026.X.Y`
itself published skips the candidate.

**Try a candidate yourself.** `npm i -g @cleocode/cleo@candidate` installs the
newest candidate; `node scripts/release-canary-soak.mjs --version
2026.X.Y-rc.ci.<n>` runs the same health checks in a sandbox.

**Rolling back.** Without a token, `latest` cannot be moved by hand. A bad
release is fixed forward: revert or fix on main and ship the next patch version,
which goes through the same candidate gate. A package's first-ever publish gets
`latest` from the registry regardless of `--tag candidate` (npm tags a package's
first version `latest`): when a package is added to `publish_pkg`, its first
candidate is that package's `latest` until the final phase publishes the release,
so never add a new package in a hotfix. The automatic candidate is
`-rc.ci.<run number>`, so it cannot collide with a hand-cut `-rc.N` prerelease tag
(which publishes to `beta`).

**Hotfixes.** Plan the release with `cleo release plan … --hotfix`. release.yml
writes `"cleo": { "hotfix": true }` into `@cleocode/cleo`'s package.json from
the committed plan (T13184), so the `latest` publish carries the flag, and
installed CLIs show the stronger HOTFIX notice once it is `latest` (see
[`verb-matrix.md`](../reference/verb-matrix.md)). Nothing else is needed.

## Automatic canaries

`auto-canary.yml` looks at main every 15 minutes and publishes the newest unreleased commit as
`<next version>-canary.<n>` on the `canary` dist-tag. `latest` is never touched.

- **What qualifies.** The commit's own CI push run has `CI`, `Contracts Dep Lint`, the
  `Continuity Gate` and every unit-test shard at `success`; a skipped job does not count.
  `release.yml` then verifies the tag again before it publishes.
- **Pace.** At most one an hour, and none while another `release.yml` run or the CI run of a joint
  pull request (`train/…`) is active (that one for six hours after the last canary at most), or for a commit that brings only version files. A running
  canary does not block a stable cut: the tag is pushed at once, and its run waits for the canary's.
  Releases run one at a time, and a waiting run is never dropped (`queue: max` in `release.yml`).
  When a stable release has waited more than 30 minutes for a canary, cancel the canary run
  (`gh run cancel <id>`), never the release.
  Stable notes start from the last stable tag.
- **Failed start.** A canary that was tagged but has no `release.yml` run is started again by the
  next look, with the same tag.
- **Stop switch.** `gh variable set AUTO_CANARY --body off` stops new canaries;
  `gh variable delete AUTO_CANARY` starts them again. Cancel a running one with `gh run cancel <id>`.
- **Rolling back.** A published canary cannot be withdrawn and the dist-tag is not moved. Set the
  stop switch, revert the change on main, then remove the switch: the next canary carries the
  revert. Until then, install a known good version by number: `npm i -g @cleocode/cleo@<version>`.
- **Preview.** `gh workflow run auto-canary.yml -f dry_run=true` prints the choice only.

## Troubleshooting

### `cleo/merge-close` is red on a green PR

Red (`failure`) is a real refusal: an unmet verdict, a verdict by the task's
own author, an unknown task or criterion, an unbound criterion, a `Closes:`
line on an epic or closed task, or a malformed line. A criterion or named
reviewer still waiting for a verdict on the current head (none yet, or only on
an older head or an edited criterion) is `pending`, never red, so a merge
watcher may treat red as red (T15041). Fix the body (`gh pr edit <pr>
--body-file ...`) or get a verdict on the current head, then re-check with
`cleo done --from-merge <pr> --dry-run`. After a push, verdicts must be
recorded again on the new head.

### PR `CI` tested an old `main`

A PR run tests the merge ref GitHub built when the run started. A rerun or a
close-and-reopen keeps that ref; updating the branch (`gh pr update-branch` or
a rebase and push) builds a fresh one. Read the checkout step to see which
`main` was tested.

### A unit shard is red but every test passed

The flaky-quarantine budget (more than 10 quarantined tests) fails main's CI;
see "Flaky tests" above. Fix one flake, close its issue, then rerun.

### Merged, but the task stayed open

Run `cleo done --from-merge <pr> --dry-run`. Typical causes: a `Refs:` line
(partial by design), a criterion with no met verdict on the merged head, red
`CI` on that head, or criteria still unbound by any merged PR. A PR merged
before the sweep existed is closed with `cleo done <id> --plan`, then
`cleo verify` and `cleo complete`.

### Worktree not removed after merge

`worktree-cleanup.yml` runs on `pull_request: closed` with `merged == true` and
on pushes to `main`, and runs `cleo worktree destroy <taskId>` for each task id it finds. Check its run log. Every removal goes through `disposeWorktree`, which keeps a worktree that holds anything not proven safe to delete.

---

## References

- `AGENTS.md` — Release & Branching (ADR-065 · ADR-087) section
- [`branch-protection-setup.md`](./branch-protection-setup.md) — branch protection API commands
- [`verb-matrix.md`](../reference/verb-matrix.md) — release verb surface
- [`pr-cadence.md`](../spec/pr-cadence.md) — task-to-PR-to-release traceability (ADR-099)
- `packages/core/src/tasks/merge-close.ts` — sweep, receipt and pre-merge status
