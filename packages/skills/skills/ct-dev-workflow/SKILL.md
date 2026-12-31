---
name: ct-dev-workflow
description: Development workflow orchestration for task-driven development with atomic commits, conventional commit messages, and systematic release processes. Enforces task traceability, branch discipline, smart test scope selection, and GitHub Actions integration. Use when committing code, creating releases, managing branches, or following contribution protocols. Triggers on commit operations, release preparation, or workflow compliance needs.
version: 3.41.0
protocol: contribution
dependencies: []
sharedResources:
  - subagent-protocol-base
  - task-system-integration
compatibility:
  - claude-code
  - cursor
  - windsurf
  - gemini-cli
license: MIT
metadata:
  version: 3.41.0
  tier: core
  install: harness
  covers:
    - .github/workflows/release-prepare.yml
    - packages/cleo/src/cli/commands/hook.ts
    - packages/core/src/init.ts
    - packages/cleo/src/cli/commands/init.ts
    - packages/core/src/git/hooks-install.ts
    - packages/core/src/hooks.ts
    - packages/core/templates/git-hooks/**
    - packages/contracts/src/git-hooks.ts
    - packages/core/src/tasks/merge-train.ts
    - packages/cleo/src/cli/commands/merge.ts
  lastReviewed: 2026-12-29
  stability: stable
---

# Development Workflow Context Injection

Opt-in unified-hook releases use the numbered `vYYYY.MM.N-canary.N` channel
through `cleo release cut` and the OIDC workflow. The version suffix picks the npm
dist-tag, so publication stays on `canary` and does not advance to `latest`. Preserve registry retries and installed-package soak
checks. Stable promotion needs the separately retained, source-bound live harness
and hosted VidaPeps pilot evidence; missing or unavailable verification holds it.
The stable target may follow the canary base when npm has already advanced, but
every receipt must still bind to the exact canary and implementation digest.
Reject backward targets and prerelease targets; use the normal stable pipeline.

Before editing, inspect focus/briefing authority and coverage. Missing evidence
means UNKNOWN impact; current static coverage does not prove every runtime caller.
Task start, verification, completion, and handoff expose assessed coverage. Preserve
these limitations in PR and handoff claims, and recheck after source changes.
Use the repair matrix and sourced foreground resolutions; verify postconditions
and retain receipt recovery. Record actionable learning rather than empty traces.

**Protocol**: @src/protocols/contribution.md
**Type**: Context Injection (cleo-subagent)
**Version**: 3.0.0

---

## Purpose

Context injection for development workflow tasks spawned via cleo-subagent. Provides domain expertise for atomic commits with task traceability, conventional commit messages, and systematic release processes.

---

## Core Principle: Task-Driven Development

> **CRITICAL**: NO code changes or commits without a tracked task.

Every commit MUST be traceable to a CLEO task. This ensures:
- Work is planned and tracked
- Changes are reviewable and reversible
- Progress is measurable
- Context is preserved for future agents

---

## Immutable Constraints (WORKFLOW)

| ID | Rule | Enforcement |
|----|------|-------------|
| WF-001 | Task required | NO commits without CLEO task reference |
| WF-002 | Branch discipline | NO commits to main/master |
| WF-003 | Atomic commits | ONE logical change per commit |
| WF-004 | Conventional format | `<type>(<scope>): <description>` |
| WF-005 | Tests before push | Relevant tests MUST pass |

---

## Git hook compatibility (T13349)

Init, upgrade and explicit Git hook installation share the ownership-aware installer.
Resolve the effective hook directory through Git, including `core.hooksPath` and
linked worktrees. Preserve foreign hooks and customized managed hooks; a CLEO
marker alone never authorizes replacement. Refresh only exact shipped legacy
bodies or receipt-owned content, using locked atomic writes and hash-guarded
rollback. Report conflicts with the suggested integration snippet.

Receipts and locks stay in Git-private common metadata, including when
`core.hooksPath` selects tracked files. Default installation preserves hook
paths inside the checkout. Use `cleo init --git-hooks-only --allow-tracked-hooks-path` only after
reviewing the tracked destination; this opt-in still preserves foreign and
customized hooks. Init warnings carry the exact opt-in command.

The pre-push wrapper spools Git stdin once for task IDs and shared project checks.
Besides Merge/Revert/fixup!/squash!/amend!, commit-msg and pre-push accept the exact
subject `initial: cleo init` (the empty commit `cleo init` makes so HEAD resolves; T13577),
only on a parentless first commit (T13582); a later commit with that subject, or any
longer or different subject, still needs a task ID. A template change adds the
previously shipped hash to `legacy-hashes.json` so installed copies refresh.
A push to `rescue/*` skips the task-ID check (T14803: rescue commits are WIP); its project hooks
still run, bounded by `CLEO_RESCUE_HOOK_TIMEOUT` seconds (default 30). A timeout lets the rescue through with
the `NOT gated by project hooks` warning; an explicit project verdict (exit 1) still blocks. The merge-cleanup
rescue pushes tracked changes only and keeps a worktree that holds an untracked, non-ignored file.
commit-msg also stamps `Cleo-Session:` / `Cleo-Agent:` trailers from `CLEO_SESSION_ID` /
`CLEO_AGENT_ID` (replacing them on an amend; T14718): a PR's commit trailers name its
authors for `cleo review verdict`, alongside the task's claimants. Commit with your own
session exported, or the delivering session must `cleo claim` the task.

Make a worktree with `cleo worktree create <taskId> [--base <ref>] [--purpose "..."]` (T16743), never
with `git worktree add`: it lies at the one known place and its task, maker and purpose are recorded.
It starts from the default branch of the remote, fetched now; without an answer it says which local commit it took
and how old that is. A second call names the existing one; `--finish` completes one that a kill left half-made.

A branch is bound to its task when it is created (T14995): `createWorktree`,
`cleo worktree adopt` (never a detached HEAD) and `post-checkout` (on `git checkout -b` of a
branch naming a task: the first word-bounded `T####` under any prefix, `docs/T1-x` too) set `git config branch.<name>.cleoTask` (hooks add `cleoSession` from
`CLEO_SESSION_ID`); a branch made by plain `git branch` is bound by commit-msg on its first
commit. An existing binding is never overwritten and git carries it across `git branch -m`.
`post-checkout` also records who made a new branch (`cleoAgent`, `cleoConversation`) and logs every
hand-made `git worktree add` with its caller (T16296). What it missed is logged when CLEO next lists
worktrees; `cleo worktree list --unexplained` shows each worktree and branch with no known maker or task.
commit-msg writes the current binding as a `Cleo-Task:` trailer on every commit git runs
it for, merges, reverts and fixups included (a revert or fixup that already has one keeps it).
Commits git makes without the hook (`git revert --no-edit`, `--no-verify`, some cherry-picks)
are attributed at read time from the branch binding (`derived-attribution`), never unbound.
`cleo doctor bindings` reports drift (renamed or reused branches, counted from both the
trailer and the subject; retargeted PRs; `Closes:` on an epic or closed task; unbound
branches, PRs and worktrees; worktree directories naming another task; tasks with several
open PRs; an open-PR list cut at its limit). It matches a PR to a local branch only when the
head is in this repository, never a fork's same-name ref. A branch with no task id whose PR
names one is bound from the PR at read time; `cleo doctor bindings --apply` records it and
the other unambiguous bindings compare-and-set (a binding changed since the plan is skipped
as stale), each with an undo that restores the prior value only while the repair stands.
Each write is a conditional git call under git's config lock (`--unset --fixed-value` of the
expected value, `--add` of the new one), read back and withdrawn if it lost a race.
The pre-merge `cleo/merge-close` status fails a `Closes:` line naming an epic or an
already-closed task.

The managed pre-commit refuses CLEO runtime state staged at ANY path (T14189):
`cleo.db`/`brain.db`/`tasks.db` and their WAL sidecars by name, a `project-info.json`
naming a `"projectId"`, and `.cleo/config.json` or a byte-identical copy. It lists the
paths and `git reset -q -- <paths>`; `cleo doctor` runs the same rule (`staged_cleo_state`).
This repository's `.githooks/pre-commit` calls the template rather than copying it.
A project may keep all of `.cleo/` out of git by its own rule (T16780): the hook accepts that, and
`cleo init`, `cleo upgrade` and `cleo doctor --fix` leave the rule. The hook refuses only when
`.cleo/.gitignore` itself hides CLEO's shared files. `/.cleo/` hides everything; under `/.cleo/*` the
allow lines of `.cleo/.gitignore` still show files. `cleo upgrade --track-cleo-files` removes the rule.

It also refuses any added or modified `.cleo/` path the shipped `.cleo/.gitignore` EXPLICIT
DENY rules name (backups, quarantine, logs, caches; T14549). The rules are embedded in the
hook as git pathspecs (`runtimePathspecs()`, test-enforced), so a user-edited
`.cleo/.gitignore` cannot disable it, and git matches them, so no quote, space or newline in
a name slips past. It prints an exact untrack command and `cleo doctor --fix`; every staged
change but a deletion (the repair) is checked, including renames and type changes. A FOREIGN pre-commit (no CLEO marker) is chained, not
skipped: it moves to `pre-commit.cleo-chained` and runs FIRST, so every check sees the
index it leaves; its failure stops the commit. A customized CLEO copy is still preserved.
`cleo doctor` reports git-tracked `.cleo` runtime files (`tracked_cleo_runtime`: error for
SQLite store files and sidecars, warning for the rest; `--fix` runs `git rm --cached` only and prints
the commit) and `cleo init`, `cleo upgrade` and `cleo session start` warn about them.

`cleo init` and `cleo upgrade` no longer seed the CleoOS hub (Pi extensions, CANT
workflows, justfile) into the global CLEO home (T13994, ADR-098); only the deprecated
`cleo admin scaffold-hub` still does. `cleo init` no longer looks for `CLEOOS-IDENTITY.md`, which
the package stopped shipping; a file of your own is still read (T16623). A file that `cleo init` reads
from a package must be in that package: `scripts/packed-install-smoke.mjs` records its lookups
through Node (not those of a shell, a worker or a native module) and fails on one that only the
repository or its build has, and on an unknown warning of init (T16481).
`cleo init` and `cleo upgrade` write the canonical `cleo-lead` and `cleo-worker` agent files
(`@cleocode/agents` `definitions/`) for every detected provider whose CAAMP registry entry
declares `agentDefinitions` (Claude Code `.claude/agents/`, OpenCode `.opencode/agents/`); other
providers are reported as unsupported. Re-runs change nothing, and a file without CLEO's
generated marker is never overwritten (T14378). The lead is written only where the format can
restrict it: Claude Code gets `Agent(cleo-worker)`, the `cleo_run` runner and its MCP server
(`cleo orchestrate lead-runner`), with Bash, Edit and Write denied; OpenCode files cannot hold a
tool allow-list, so its lead is reported as not installed (T14374).
`cleo init` installs the packaged agent templates into `.cleo/cant/agents/` and records each
template's digest in `seed_sha256`. That digest is the only proof `cleo agent doctor --repair`
accepts before it refreshes an installed seed that no longer parses; an edited file is reported,
never overwritten, and a replaced file is kept as `<file>.bak-<instant>` (T14654).
On a project with no tasks, `cleo init`'s next steps start with the root saga
(`cleo saga create --title ... --acceptance ...`), the only node allowed without a parent; the
first `cleo add` refusal names the same command (T14186).
With `orchestrate.leadWorker.v1` on and `agentmbx` installed, `cleo init` records
`orchestrate.leadMailbox` as `<project>-<id-hash>-lead` (`cleo upgrade` records it too — on an
already-initialized project `init` refuses and `--force` resets config, so `upgrade` is the
non-destructive verb, T14448); spawn and fanout name it in worker
prompts when `--lead-mbx` is not given. Without `agentmbx`, both warn and write nothing;
with the flag off they neither probe nor name one (T14379, T14448).
`cleo init` and `cleo upgrade` also install or re-pin the machine's steward unit (a launchd
LaunchAgent or a systemd user timer running `cleo maintain` every six hours, with the absolute
node and CLI paths of the running CLI) and return it as `stewardUnit`. That pass checks every
registered store and changes no memory; `cleo maintain --consolidate` says what consolidating
would change and starts only with `--yes` (T15928). Only a global install
(the package under `npm root -g`, `pnpm root -g`, the node prefix or Volta, outside any CLEO
worktree or source checkout) with the real `HOME` touches the unit, so a worktree build or a
sandbox test never does; CI jobs and `CLEO_STEWARD_UNIT_DISABLE=1` skip it too. Refusals are
recorded; a refused real install (`not-installed`), a failed install, or a pinned path that
vanished (`stale-path`) shows as `W_STEWARD_UNIT` in the briefing, and `cleo maintain --uninstall-unit` removes it and records an opt-out (T14750).
It probes CLEO_PROJECT_HOOK_V1 before invoking the implemented CLI adapter;
missing or incompatible runners warn and allow. `cleo hook run --probe -- execution`
answers EXEC or INERT (older builds answer V1; stable builds before 2026.10.17 are
inert). Every ungated push, including a hooks-inert `cleo` first on PATH, prints one
pre-push stderr line `WARNING: push NOT gated by project hooks: <reason>`, flagging a
checkout whose activation is on (T13774). Verify nested checkout paths, linked
worktrees, custom hook paths, historical release bodies and corrupt receipts
with focused Git fixtures before changing this delivery path.

The four `post-*` managed hooks (`post-merge`, `post-commit`, `post-checkout`,
`post-rewrite`; T12349) keep the NEXUS index current and never block. In shell they
start `cleo nexus auto-reindex` detached, except in a linked worktree, when git config
`cleo.nexusAutoReindex` is `false`, or when `CLEO_NEXUS_AUTO_REINDEX=off` (vitest.setup.ts
sets this for every test fork). `post-checkout` skips file checkouts. Git ignores a
`post-*` exit status, so a foreign hook at one of these names is chained, not skipped:
it moves to `<name>.cleo-chained`, and the CLEO hook `exec`s it last with the same
arguments and stdin. A refresh of a receipt-owned hook keeps its first pre-CLEO image.
`cleo nexus hooks install` turns the refresh on (idempotent). `cleo nexus hooks
uninstall` sets the marker to `false`, which init, upgrade and `checkGitHooks` respect,
and restores the three refresh hooks exactly: it renames each chained hook back and
removes any hook CLEO created. A hook edited since install is kept and reported in `skipped`.
`cleo run` admits a git command whose only hooks are these unmodified refresh hooks, with no
executable `.cleo-chained` sibling, as a light job (`isDetachedCleoHook`, T14384); the refresh
itself is admitted as `cleo run --class scan`. A customized or chained hook keeps the class plan.

The refresh runs one at a time per project (`.cleo/nexus-reindex.lock`). A request
that finds the lock held leaves `.cleo/nexus-reindex.pending`, so a burst coalesces
into one follow-up pass by the holder. `nexus analyze` is incremental by default and
is admitted through `cleo run --class scan` at the lowest priority: it never joins the
queue, tries only when nothing is waiting, and records `deferred` after
`nexus.reindexOnMerge.timeoutSeconds` (300). When the refresh is off, `post-merge`
still runs the opt-in `cleo nexus reindex-on-merge` (T14010; `cleo.nexusReindexOnMerge`
marker, base branch only, `--enable` / `--disable`), which uses the same lock.

---


## Task Tracking Integration

### Before Any Work

```bash
# 1. Verify you have a task
cleo current

# 2. If no task, find or create one
cleo find "relevant query"
cleo add "Task title" --description "What you're doing" --parent T001
cleo start T123
# 3. If 'cleo start' fails with E_SESSION_UNBOUND (spawned workers and
#    subagents are already bound), bind first, then retry:
#    cleo session start --scope global --name "<what you are doing>"
#    (or: cleo session resume <id>)
```

### Commit Message Format

**MUST** include task reference:

```
<type>(<scope>): <description>

<body explaining why>

Task: T123
Co-Authored-By: Claude <noreply@anthropic.com>
```

**Example:**
```
fix(auth): prevent token expiry race condition

The refresh token was being invalidated before the new access
token was validated, causing intermittent auth failures.

Task: T1456
Co-Authored-By: Claude <noreply@anthropic.com>
```

---

## Branch & Subagent Awareness

### Single Branch Reality

Subagents share the parent session's branch. This means:

- All work happens on the same branch
- No parallel feature branches from subagents
- Commits are sequential, not parallel
- Worktrees needed for true branch isolation

### Branch Strategy

```bash
# Check current branch
git branch --show-current

# Feature work (typical pattern)
main → feature/T123-description → PR → main

# Branch naming
feature/T123-auth-improvements     # Task-prefixed
fix/T456-token-validation          # Bug fix
```

---

## Gate System (Simplified)

Not all gates apply to all changes. Follow the decision matrix. Required gates also follow the task's evidence kind (`verification.requiredGatesByKind`): research and documentation tasks owe the required gates without `testsPassed`/`qaPassed` until their work touches any non-document path, which restores the full code gates.

### G0: Pre-Flight Check

**Always required.**

```bash
# 1. Verify task context
cleo current
# MUST have a current task

# 2. Check branch
git branch --show-current
# MUST NOT be main/master

# 3. Check for uncommitted work
git status --porcelain
# Review staged/unstaged changes
```

### G1: Classify Change

| Type | Description | Tests Needed | Version Bump |
|------|-------------|--------------|--------------|
| `feat` | New feature | Related tests | MINOR |
| `fix` | Bug fix | Regression test | PATCH |
| `docs` | Documentation | None | None |
| `refactor` | Code restructure | Affected tests | PATCH |
| `test` | Test additions | The new tests | None |
| `chore` | Maintenance | None | None |
| `perf` | Performance | Perf tests | PATCH |
| `security` | Security fix | Security tests | PATCH |

### G2: Testing (Smart Scope)

On main pushes, CLEO runs the full Linux unit suite on the Node floor and
type-checks both the floor and Node 26. Nightly CI and release preparation
run the Node 26 shards. Reusing a verified main run skips only the floor
shards in release preflight (T15792).

| Change Type | Test Scope | Command |
|-------------|------------|---------|
| `feat` | Related module tests | `bats tests/unit/feature.bats` |
| `fix` | Regression + affected | `bats tests/unit/affected.bats` |
| `docs` | None (CI validates) | Skip |
| `refactor` | Affected modules | `bats tests/unit/module*.bats` |
| `test` | The new tests only | `bats tests/unit/new.bats` |
| `chore` | Syntax check only | `bash -n scripts/*.sh` |

**When to run full suite locally:**
- Before release (version bump)
- Major refactoring
- Cross-cutting changes
- User explicitly requests

```bash
# Full suite (when needed)
./tests/run-all-tests.sh

# Targeted tests (typical)
bats tests/unit/specific-feature.bats
bats tests/integration/workflow.bats

# Quick syntax check
bash -n scripts/*.sh lib/*.sh
```

### G3: Commit

```bash
# 1. Get task info
task_id=$(cleo current --quiet)

# 2. Stage changes (be specific for atomic commits)
git add scripts/specific-file.sh lib/related.sh

# 3. Create commit with task reference
git commit -m "$(cat <<'EOF'
fix(auth): prevent token expiry race condition

The refresh token was being invalidated before validation.

Task: T1456
Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"
```

### G4: Push (Triggers CI)

```bash
# Push branch (CI runs full tests)
git push origin HEAD

# CI will run:
# - Full test suite
# - ShellCheck linting
# - JSON validation
# - Documentation drift check
# - Installation test
```

### G5: Pull request

Every change reaches main through a PR. The body names each task and the ACs the
PR delivers, one line per task (ADR-099):

```
Closes: T1456 AC1,AC2
Refs: T1400 AC3
```

`Closes:` completes the task once its ACs are covered; `Refs:` binds ACs for
partial delivery. The PR text never waives an AC. Check the lines against the
store before merge:

```bash
cleo done --from-merge <pr> --dry-run
```

A reviewer that is not the author records a verdict per AC on the PR head
(`cleo review packet <pr> --task T1456`, then `cleo review verdict`). Merge on
green `CI`; the merge sweep closes the task and records its evidence. No step
follows the merge.

For mailbox context, `cleo resume --board` reads up to ten in-flight task IDs in
one project-scoped AgentMBX search. Each resume checks the current lease. A mailbox
warning means coverage is incomplete. Check the installed AgentMBX version and
the active identity before concluding that no mail exists. Read the referenced
message before acting on its subject. Legacy AgentMBX text searches cannot
verify project scope and produce a warning. Mailbox results are never cached.

Check `mergeQueue.listing` before counting PRs. A `live` result comes from GitHub
and `cached` reuses a snapshot for up to 30 seconds. If `mergeQueue.available` is false, use any listed heads for navigation
only. Check `mergeQueue.reason` before retrying. An unavailable or disabled
listing leaves the number of open PRs unknown. If `possiblyTruncated` is
true, check the remaining PRs on GitHub before planning merge order. For
cached task links, use `cleo review links` and verify heads independently.

`cleo resume --board` matches open PRs to local branches by same-repository head ref.
It reads Git, GitHub, mailbox intent and orphan reconciliation concurrently,
each with its own deadline. PR snapshots can be up to 30 seconds old. Each Git
probe gets its own deadline, and failed Git probes collapse into one summary
warning. Check `warnings` and use `cleo merge train` for a fresh check before
relying on the reviewed head. Local commits may still be unpushed. The Git
inventory flags mismatched Closes lines separately from Refs.

Use `cleo session board --lead --prs` to recheck saved PR instructions.
A saved action starts as `unknown`. An issue number stays unknown while
other PRs in the same query can still be verified. If the head list is
incomplete or unavailable, fetch it again before acting. A live PR status
does not authorize a merge. The merge train still stops on GitHub API errors.

`cleo merge train` previews up to three PRs concurrently and returns decisions
in PR number order. Detailed resume uses the same preview. It can read migration
files from the exact local commit for a same-repository PR. Branch tips and
unavailable files still come from GitHub.

After a restart, check `duplicateSessions` on `cleo resume` or
`cleo session board --lead`. Only the named holder should claim work, send
mail, record a verdict or run `cleo merge train --execute`. A duplicate with
its own ID can run `cleo session end` or `cleo session suspend <id>`. For a
shared ID, use `holderBinding` and `duplicateBinding` to stop only the extra
conversation. A holder without a live process binding yields after 24 hours
without a heartbeat. Retry `cleo session resume <id>` to take the vacant role.

`cleo merge train --execute` handles one PR at a time and checks the lock
before each PR. It merges only the exact head that was reviewed (pinned with
`--match-head-commit`), when the required checks are green on that sha in each
run's latest attempt, the review check passes and `done --from-merge --dry-run`
says nothing waits, is refused or is unmapped (a task id this store does not hold). An infra-only red (runner shutdown, cancel)
gets its failed jobs rerun, at most 3 times per head; a real red is reported
once and never rerun. The review is judged first: a head whose review check
has gaps gets at most one infra rerun, and each decision states the review
state (`review: ready` or `gaps: ...`) before the rerun decision. Main is judged by its push-event required checks (a required job that skips on a push run, such as `PR checks`, is not red), and the verdict names the commit it judged; while the newest main commit's runs are still running the train reports main pending, never an older run's verdict. Nothing merges while main is red except
a PR labelled `main-fix`; `Merge-After: #<n>` holds a PR until PR n merged.
A PR body line `Reviewer: <agent-id>` names who must review it: the train and the pre-merge `cleo/merge-close` status hold the PR until that agent has a `met` verdict on the current head, and another agent's verdict does not release it (a push makes the verdict stale, unless it only merged main in and the PR's net diff is unchanged: then the verdict carries forward to the new head, shown under `carried` and audited once as `review.carry-forward`; a dry run of the train writes no such row, T14908). Names match without case or separators, so `AxiomDev` is `axiom-dev`. The train stores a body-named reviewer the first time it sees the PR, even a draft or one with CI pending, so editing the body later does not drop them. To name a reviewer up front, run `cleo review request <pr> --task T#### --reviewer <agent>`. `--withdraw --reason "..."` releases one, is audited, and wins over a body line naming the same agent. The line is read as a plain line, a heading, bold, a whole line in backticks, inside an HTML comment, a checklist item (`- [ ] Reviewer: ...`), a `| Reviewer | <agent> |` table row, or with a fullwidth colon; a trailing note after the name is ignored. The train stores a body-named reviewer on its first execute run (a dry run writes nothing) and only when the body names a task (`Closes:` or `Refs:`); without a task it reads the body line each run. The reviewer may not be an author of the change (a claim holder, a `Cleo-Agent:` commit trailer or the task assignee, compared by agent name because all agents share one gh login): `cleo review request` refuses one, and a body line naming one holds the PR. A line that starts with `Reviewer` but cannot be read (`| Reviewer: x | y |`, `Reviewer = x`) holds the PR as an unparseable reviewer line; an HTML-escaped colon (`Reviewer&#58;`) is read as a colon. The `cleo/merge-close` status holds too when the stored reviewers cannot be read, and goes green only when they can.
Once the merge commit has a completed push run, the train runs the merge sweep
for the PR. One train runs per repository, and a train that stops says so.

### G6: Release

Commits never bump versions or tag. Each user-facing change carries a
`.changeset/` entry, and a release is one command run by the lead:

```bash
cleo release cut v2026.MM.N --dry-run   # green sha, notes, packages, task report
cleo release cut v2026.MM.N             # tags; release.yml builds and publishes
```

The full macOS unit suite checks main once a night and on demand in
`macos-main.yml`; a pull request runs only its Mac-specific tests on macOS.
A stable release publishes only after such a run of the last 24 hours, with no
Mac-relevant change after it, is green; `release.yml` starts one when there is none.

---

## Quick Decision Matrix

### What Tests to Run?

| Change | Local Tests | Rely on CI |
|--------|-------------|------------|
| Single file fix | Related unit test | Yes |
| New feature | Feature tests | Yes |
| Docs only | None | Yes |
| Schema change | Schema tests | Yes |
| Cross-cutting refactor | Full suite | Yes |
| Release prep | Full suite | Yes |

### Do I Need a Version Bump?

No. Add a `.changeset/` entry for user-facing changes; versions and tags come
from `cleo release cut`.

---

## PR Cadence (D11212)

Many small PRs, each tied to a task group, so every change is traceable from
task to PR to release (spec: `cleo docs fetch pr-cadence`):

- **One PR per task group.** A PR delivers one task, or a few tasks that cannot
  land apart. Never bundle unrelated tasks to save a CI run.
- **Small.** Reviewable in one sitting. Split a large task into PRs that each
  keep `main` green: `Refs:` on each, `Closes:` on the last.
- **Name the tasks.** One body line per task: `Closes: T#### AC1,AC2` or
  `Refs: T#### AC3`. The `PR Task Lines` check flags a PR with none or with a
  malformed line. A change no task owns takes the `no-task` label.
- **Changeset** with the same `tasks:` for user-facing changes; release notes
  are built from them.
- **Durability ledger** (SG-CLEO-DURABILITY PRs, T14247). The body carries a
  `Ledger:` line pairing every exception it adds with the rule it deletes.
  Items follow on the line (`;`-separated) or as bullets below it:
  `adds <kind> <name> -> deletes <rule>`, `adds model <name>`,
  `adds part <name>`, `deletes <rule>`, or `adds nothing`. Exception kinds
  (`verdict`, `code`, `key`, `flag`, `registry`, `gate`) need the
  `-> deletes` pairing; `model` (a receipt, a census, measured charges) and
  `part` (a helper, predicate, job, report, verb or field that adds no rule)
  do not. The `PR Task Lines` workflow flags a PR with a `Ledger:` or
  `Durability:` line whose ledger is missing, malformed or unpaired
  (`scripts/lint-pr-ledger.mjs`).
- **CLEO's own repository: draft plus entry check (T16451).** Open the PR as a
  draft and keep it one; a draft runs lint only. Then run its entry check, which
  runs the nearest tests, the module budgets and the type check on one machine:
  `gh workflow run repeat-run.yml -f commit=<head sha> -f base=main`. The result
  is the status `Member tests` on that commit; every new head needs a new check.
  A change to Studio, the packing scripts or the install smoke also runs that smoke.
  With more than 300 test files near the change it runs only the changed ones, and
  the group's full run is the proof.
  Only a joint branch (`train/…`), which the lead's builder makes from green
  members, and a PR the lead names as an exception leave draft and get the full
  run. Never mark another PR ready yourself. A head that stands on another branch
  names that branch's commit as `base`: with `main` that branch's files count too
  (the log says `Own change: n files, tests: m`). At most three entry checks run
  at once; the others wait. The lead's builder adds `-f extra=true` for three more
  while no joint run or release waits for a machine.
- **Batch at release time, not in PRs.** PRs merge one at a time on green
  `CI`; `cleo release cut` ships everything merged since the last tag.

---

## Task System Integration

@skills/_shared/task-system-integration.md

### CLEO Integration Commands

```bash
# Task lifecycle
cleo current                 # Current task
cleo start T123              # Start task (on E_SESSION_UNBOUND: bind a session, see above)
cleo complete T123           # Mark done (no-PR work; PR work closes on merge)

# Find existing work
cleo find "query"            # Search tasks
cleo list --status pending   # Pending work

# Create new work
cleo add "Title" --parent T001 --description "..."

# Session management
cleo session status          # Current session
cleo update T001 --note "Completed X, Y; next Z"   # intent cleo resume shows; session end is optional
```

---

## Subagent Protocol

@skills/_shared/subagent-protocol-base.md

### Output Requirements

1. MUST record workflow summary with `cleo docs add {{TASK_ID}} --content - --type note --slug {{TOPIC_SLUG}}` (never a raw file under `.cleo/agent-outputs/`)
2. MUST record ONE manifest entry: `cleo manifest append --entry '<entry JSON>'` (the flat manifest file is retired, ADR-027)
3. MUST return ONLY: "Workflow complete. Manifest appended to pipeline_manifest."
4. MUST NOT return full commit/release details in response

---

## Complete Workflow Examples

### Example 1: Bug Fix (Typical)

```bash
# 1. Verify task
cleo current
# Output: T1456 - Fix token validation

# 2. Make changes
# ... edit files ...

# 3. Run relevant test
bats tests/unit/auth.bats

# 4. Stage specific files
git add lib/auth.sh scripts/login.sh

# 5. Commit with task
git commit -m "$(cat <<'EOF'
fix(auth): prevent token expiry race condition

Task: T1456
Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"

# 6. Push and open a PR whose body says `Closes: T1456 AC1,AC2`
git push origin HEAD
gh pr create --fill
cleo done --from-merge <pr> --dry-run

# 7. Merge on green CI after the per-AC review; the merge sweep closes T1456
```

### Example 2: Documentation Only

```bash
# 1. Verify task
cleo current  # T1550 - Update README

# 2. Make doc changes
# ... edit docs ...

# 3. No tests needed (CI validates)

# 4. Commit
git add docs/ README.md
git commit -m "$(cat <<'EOF'
docs: update installation instructions

Task: T1550
Co-Authored-By: Claude <noreply@anthropic.com>
EOF
)"

# 5. Push and open a PR whose body says `Closes: T1550 AC1`
git push origin HEAD
gh pr create --fill

# 6. Merge on green CI after the per-AC review; the merge sweep closes T1550
```

---

## Anti-Patterns

| Pattern | Problem | Solution |
|---------|---------|----------|
| No task reference | Untracked work | Create/find task first |
| Committing to main | Bypass review | Use feature branches |
| Running full tests always | Slow iteration | Use smart test scope |
| Skipping CI | Missing validations | Always push, let CI run |
| Manual release creation | Inconsistent releases | Use tag, GH Actions |
| Giant commits | Hard to review/revert | Atomic commits |
| Vague commit messages | Lost context | Conventional + task ref |
| Raw sync `gh`/`git`/`ps` exec | Its timeout SIGTERMs only the child and then waits for it, so a child that ignores SIGTERM blocks the CLI forever (T14670) | Wrap the options: `execFileSync('git', args, boundedExecOptions({...}))` from `@cleocode/paths` |

---

## Critical Rules Summary

1. **Always have a task** before making changes
2. **Always include task reference** in commit message
3. **Never commit to main/master** directly
4. **Run relevant tests** locally, not always full suite
5. **Let CI validate** with full test suite on push
6. **Use tags for releases** - GitHub Actions handles the rest
7. **One logical change** per commit (atomic)
8. **Conventional commit format** with task reference

## Shared project hooks and managed Git delivery

Provider delivery receives canonical SDK file reads and Git discovery through a contracts port.
Adapters do not acquire a runtime dependency on core for these utilities.

CLEO's own harness hooks are separate from project hooks: `cleo hook heavy-command`
(PreToolUse), `cleo hook stop` (Stop; it runs ask-enforce) and, for Claude Code, `cleo hook session-end`
(SessionEnd), `cleo hook subagent-start` (SubagentStart, the ct-lean rules for Agent-tool subagents) and `cleo hook side-file`
(PreToolUse, stores a state, handoff, plan or to-do file in CLEO before it is written and refuses the clear ones with the id of the record;
`cleo config set sideFiles.mode enforce|observe|off` (observe only counts), `CLEO_SIDE_FILES` on top; turning it off is recorded; `cleo config set sideFiles.exclude '["<folder>"]'` leaves folders alone; its copies stay on this computer, listed by `cleo save --list` and removed by `cleo save --forget <id>` or `--forget-folder <path>`; `cleo hook stop` and `session-end` take in what a script wrote, and the pre-commit hook holds such a file back in an agent's commit) are installed together by
`cleo init`/`cleo upgrade` or `cleo doctor heavy-command-hook --fix`, and fail open.
Claude Code's `AskUserQuestion` has a separate PreToolUse guard. `cleo hook ask-enforce --provider claude-code --park`
saves the question or finds its existing decision before display. A failed write or a subagent
blocks the dialog. Without a bound main session or available CLI, the hook warns and allows
display without recovery. PostToolUse records only exact choices for that call. Check unmatched
answers with `cleo ask show <decisionId>`. After a crash, follow `pendingQuestions.read` on the
lead board. On other providers, run `cleo ask` before invoking the ask tool.

Codex's PreToolUse and Stop hooks live in the user-global `$CODEX_HOME/hooks.json` (default
`~/.codex/hooks.json`, T14999): Codex keys hook trust by the declaring file's path, so a project
`.codex/hooks.json` was asked about again in every new worktree. They act only inside a CLEO project
(a `.cleo/` at or above the cwd). `cleo init`/`cleo upgrade` never write that user-global file
(T13409): they report Codex `needs-consent` until `cleo doctor heavy-command-hook --fix` installs it.
`cleo doctor heavy-command-hook` reports CLEO hooks left in a
project or worktree `.codex/hooks.json`; `--dry-run` lists the global write and those files, `--fix`
makes both. Edits are surgical and never move a user hook (Codex keys trust by
`<path>:<event>:<group>:<handler>`): CLEO's groups go after the user's, and a CLEO hook before a user
hook is left for the user to remove. Tracked files stay. Trusting the hooks in Codex `/hooks` stays the owner's step.

Project business rules live in tracked `.cleo/hooks.json`; generated provider entries
are delivery outputs. hooks-v1 was promoted in v2026.10.17 and is released in source
(T13776), so every build activates and runs project hooks. The release gate
(`core/src/hooks/release-gate.ts`, T13557) stays for a future hook feature: while one is
unreleased, `cleo hook sync --activate` refuses with `E_HOOKS_V1_UNRELEASED` and existing
receipts report `unreleased` and never run. Preview with `cleo hook sync --dry-run`; explicit local activation
uses `cleo hook sync --activate` and binds definitions, handlers and dependencies to
current hashes. Source drift requires reactivation and runs no handler: Git, worktree, direct
and CI refuse (naming `cleo hook sync --activate`) every event bound by the approved bindings
recorded at activation, the current manifest or a linked checkout's, so a deleted, rebound or
unparseable definition, or a deleted handler or dependency, stays enforced; unbound events
run no hooks (a pre-bindings activation refuses them too), and agents only warn (T13742). Agent project checks are advisory; Git applies project verdicts. Native harness trust remains separately unverified.
Inspect with `cleo doctor hooks`; `--fix` never activates definitions or grants trust.
`cleo hook sync --disable` disables execution and removes only verified managed entries:
it skips providers with no delivery receipt, creates nothing, prunes only containers
activation created, deletes a provider config (and its directory) that activation created
once it is empty, and deletes the receipt (T13743).
CI uses `cleo hook check <id> --ci --candidate <sha>` or an explicit JSON `--input` file;
CLEO infrastructure failure is an unavailable check, never successful CI evidence.
Launcher faults allow locally regardless of checker error policy. File inputs and
provider records use bounded regular-file reads; FIFOs are rejected. Unsupported
provider bindings remain unsupported in delivery summaries, including mixed bindings.

The Stop event has ONE CLEO entry per provider, `cleo hook stop --provider claude-code|codex|kimi|antigravity`
(T13796), in order goal tick → ask-enforce. Stop fires at every turn end, so it NEVER ends the CLEO
session (T13913): ending there deleted the terminal binding every turn. Claude Code's `SessionEnd`
hook (`cleo hook session-end`, always installed) runs `cleo session end --quiet` detached, waited for
at most 20 s. When that end is refused or not confirmed it exits 2 and warns `E_SESSION_NOT_ENDED` with the failed step
and its fix, which Claude Code shows the user (T15648). Codex has no session-end event, so its sessions end explicitly. The goal runtime goes first, only when
`.cleo/goals/`, `.opencode/goals/` or `.cleo/goal-store.json` exists at or above the Stop directory, inside the project and
below the home directory (`~/.cleo` is never a project). The tick runs in the directory that holds the store. It reads Stop JSON on stdin and writes JSON on stdout.
`CLEO_GOAL_TICK_COMMAND` overrides `cleo-goal tick` (alias `ocg tick`). The dispatcher sets
`CLEO_HOOK_PROVIDER` and `CLEO_GOAL_TICK_DEADLINE_MS` (epoch ms) on the child. At the deadline
(`CLEO_GOAL_TICK_TIMEOUT_MS`, default 30 s, maximum 60 s), it sends the group SIGTERM and
allows 250 ms for cleanup before SIGKILL. Two consecutive interruptions can block a session.
The third warns and falls through to ask-enforce, as do missing and failed ticks.
`cleo goal start <slug>` installs this Stop hook itself and reports it under `data.wiring`;
`cleo goal install --harness <h>` only repairs it. Follow `wiring.nextStep` when present: Codex
skips a new hook until a person trusts it in `/hooks`. For an unfinished run, `cleo goal status`
says under `data.driver` whether a host drives it, when its last turn ended and the next step
(T16503); follow `driver.fix`. `cleo doctor hooks` lists the same Stop hook under `goalStop`.
For Kimi, the first start prepares the launch home and refuses with the launch command.
It selects a separate project `KIMI_CODE_HOME` with its own login and history. Kimi allows
one continuation. Check `cleo goal status` for goals that need another prompt.
For Antigravity, the start adds a project Stop command to
`.agents/hooks.json`. Live continuation still needs confirmation. If open-goal refuses
independent verification, a lead or orchestrator can delegate the goal with
`cleo goal start <slug> --session <id>` using an active Claude Code or Codex harness
session bound to this project. Keep the verifier criteria intact.
`CLEO_GOAL_TICK=off` skips the tick. `CLEO_ASK_ENFORCE=off` or heavy-command
mode `off` (`CLEO_HEAVY_COMMAND_HOOK` / `resources.heavyCommandHook`, read at run time) skips the
ask check, as they removed its separate hook before.
Sync folds the separate ask-enforce and old session-end Stop entries into it in place; both
stay whatever the mode (Codex's is user-global and reads the mode at run time). `cleo doctor heavy-command-hook`
reports the hook `outdated` when the Stop, SessionEnd or SubagentStart entry is missing or was
written by another build (a binary updated without a re-sync, T13960); `--fix` re-syncs them.
`cleo self-update` re-syncs only the project it runs in.

Init, upgrade and inspection share the commit-msg, pre-commit and pre-push installer.
Git determines effective hooksPath and the common directory, including linked worktrees.
Exact known template hashes or local receipts authorize refresh; a marker alone does
not. Customized and foreign hooks are preserved even on forced refresh and report an
integration snippet. Rollback is guarded by the installed-content hash.
