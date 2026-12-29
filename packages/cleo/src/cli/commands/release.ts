/**
 * CLI release command group — release lifecycle management.
 *
 * One-command release (T14102):
 *   cleo release cut <version> [--dry-run]   — tag the newest green main commit; release.yml publishes
 *   cleo release write-changelog <version>   — CHANGELOG section from changesets (run by release.yml)
 *
 * Canonical 4-verb pipeline (SPEC-T9345; fallback for one release, T14114):
 *   cleo release plan <version> --epic <id>  — build the Release Plan envelope
 *   cleo release open <version>              — dispatch release-prepare workflow
 *   cleo release reconcile <version>         — post-publish provenance backfill
 *   cleo release rollback <version>          — roll back a shipped release
 *
 * One-shot end-to-end smoke (dry-run by default — see ship-e2e-smoke.ts):
 *   cleo release ship-e2e-smoke <version> --epic <id> [--execute]
 *
 * Read-only helpers:
 *   cleo release list / show / cancel / pr-status / channel
 *
 * The legacy `ship` deprecation shim was deleted in T10103 (post-T9540
 * cleanup). The replacement surface is the explicit `plan` + `open` flow
 * documented in `docs/reference/verb-matrix.md`. The new
 * `ship-e2e-smoke` verb replaces `ship` for end-to-end validation use
 * cases (it actually waits for PR + tag + npm publish before returning).
 *
 * @task T4467
 * @task T820
 * @task T9540 — Phase 6 cleanup: remove legacy start/verify/publish CLI verbs
 *               + `--workflow=false` escape hatch (their backing functions
 *               in pipeline.ts and releaseShip in engine-ops.ts were
 *               deleted alongside this change)
 * @task T9784 — rip out `release changelog` verb + release.changelog.* engine
 *               ops in favor of the canonical `cleo changeset add` +
 *               `cleo release plan` flow (Saga T9782 — single canonical
 *               system, no deprecation window)
 * @task T10103 — delete the deprecated `ship` shim + add `ship-e2e-smoke`
 *                (Saga T10099 release audit v2)
 * @epic T9498 — release v2 cutover
 * @epic T9499 — Phase 6 cleanup epic
 */

import type { ReleaseRecordInput } from '@cleocode/contracts';
import { release } from '@cleocode/core';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { defineCommand, showUsage } from '../lib/define-cli-command.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput } from '../renderers/index.js';
import { shipE2eSmokeCommand } from './release/ship-e2e-smoke.js';

/** cleo release list — list all releases */
const listCommand = defineCommand({
  meta: { name: 'list', description: 'List all releases' },
  async run() {
    await dispatchFromCli('query', 'pipeline', 'release.list', {}, { command: 'release' });
  },
});

/** cleo release show — show details for a specific release */
const showCommand = defineCommand({
  meta: { name: 'show', description: 'Show release details' },
  args: {
    version: {
      type: 'positional',
      description: 'Release version to show',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'pipeline',
      'release.show',
      { version: args.version },
      { command: 'release' },
    );
  },
});

/** cleo release cancel — cancel and remove a release in draft or prepared state */
const cancelCommand = defineCommand({
  meta: {
    name: 'cancel',
    description: 'Cancel and remove a release in draft or prepared state',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version to cancel',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'pipeline',
      'release.cancel',
      { version: args.version },
      { command: 'release' },
    );
  },
});

/** cleo release rollback — roll back a shipped release (metadata only, no git ops) */
const rollbackCommand = defineCommand({
  meta: {
    name: 'rollback',
    description: 'Roll back a shipped release (marks it as rolled-back in CLEO records)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version to roll back',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Reason for rollback',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'pipeline',
      'release.rollback',
      {
        version: args.version,
        reason: args.reason as string | undefined,
      },
      { command: 'release' },
    );
  },
});

/**
 * cleo release rollback-full — real rollback: delete git tag, revert commit, remove record.
 *
 * Unlike release.rollback (which only flips the status field in the DB),
 * this performs actual git operations to undo the release.
 *
 * @task T820 RELEASE-05
 */
const rollbackFullCommand = defineCommand({
  meta: {
    name: 'rollback-full',
    description: 'Full rollback: delete git tag, revert commit, remove release record',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version to fully roll back (e.g. 2026.4.77)',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Reason for rollback',
    },
    force: {
      type: 'boolean',
      description: 'Continue even if some git operations fail',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'pipeline',
      'release.rollback.full',
      {
        version: args.version,
        reason: args.reason as string | undefined,
        force: args.force,
      },
      { command: 'release' },
    );
  },
});

/**
 * cleo release pr-status <version> — poll CI check status for an in-progress release PR.
 *
 * Resolves the open PR for the release branch `release/v<version>` and returns
 * the current GitHub CI check statuses.  Useful for manual polling when
 * `cleo release open` is dispatched and the operator wants to track CI
 * health while waiting for the release PR to go green.
 *
 * @task T9095
 */
const prStatusCommand = defineCommand({
  meta: {
    name: 'pr-status',
    description: 'Poll CI check status for an in-progress release PR (T9095)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (e.g. 2026.5.43)',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'pipeline',
      'release.pr-status',
      { version: args.version },
      { command: 'release' },
    );
  },
});

/** cleo release channel — show the current release channel based on git branch */
const channelCommand = defineCommand({
  meta: {
    name: 'channel',
    description: 'Show the current release channel based on git branch (latest/beta/alpha)',
  },
  async run() {
    await dispatchFromCli('query', 'pipeline', 'release.channel.show', {}, { command: 'release' });
  },
});

/**
 * cleo release validate-changelog <version> — canonical CHANGELOG.md header
 * validator. Replaces the brittle `grep -qF "## [VERSION]"` step in
 * `.github/workflows/release.yml` (and any consumer-shipped release workflow)
 * with a typed CLEO verb that:
 *
 *  - Normalises both `v2026.5.94` and `2026.5.94` inputs to the canonical
 *    no-v header form (ADR-028 §2.5).
 *  - Returns a LAFS envelope with `valid`, `headerFound`, and a
 *    human-readable `reason` when the gate fails.
 *  - Exits non-zero on `valid=false` so CI workflows can treat it as a hard
 *    gate (the dispatch layer's `wrapResult` already surfaces the error
 *    envelope and sets the process exit code).
 *
 * @task T9937
 * @saga T9862
 * @adr ADR-028 §2.5
 */
const validateChangelogCommand = defineCommand({
  meta: {
    name: 'validate-changelog',
    description: 'Validate that CHANGELOG.md contains the canonical `## [VERSION]` header (T9937)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (accepts v2026.5.94 or 2026.5.94)',
      required: true,
    },
    path: {
      type: 'string',
      description: 'Override the CHANGELOG file path (default: <projectRoot>/CHANGELOG.md)',
      required: false,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'release',
      'validate-changelog',
      {
        version: args.version,
        ...(typeof args.path === 'string' && args.path.length > 0
          ? { changelogPath: args.path }
          : {}),
      },
      { command: 'release' },
    );
  },
});

// ---------------------------------------------------------------------------
// Canonical SPEC-T9345 release pipeline v2 (T9492 / T9494 / T9495)
//
// Legacy 4-step verbs (`start`, `verify`, `publish`) and their backing
// functions in `packages/core/src/release/pipeline.ts` were deleted in
// T9540 (Phase 6 of T9499) — superseded by `plan` / `open` / `reconcile`.
// `cleo verify <task> --gate X --evidence …` replaces `release verify` per
// SPEC-T9345 §12 R-422 / ADR-051.
// ---------------------------------------------------------------------------

/**
 * cleo release plan — Phase 1 verb of SPEC-T9345 release pipeline v2.
 *
 * Builds the canonical Release Plan envelope from `tasks.db` + git log +
 * previous-release state; writes `.cleo/release/<resolved-version>.plan.json`;
 * INSERTs/UPDATEs one row in the `releases` table with `status='planned'`.
 *
 * Read-mostly: NO git mutations, NO `gh` calls, NO network. Only writes are
 * the plan file under `.cleo/release/` and the `releases` table row.
 *
 * @task T9525
 * @epic T9492
 * @spec SPEC-T9345 §4.2
 */
/**
 * Exit code for a blocked release plan — `E_VALIDATION` (6) in the CLI's
 * canonical code-to-exit mapping. The envelope carries `E_READINESS_GATE_FAILED`
 * as its `codeName`; the numeric code is what the shell and the
 * `release-prepare.yml` workflow see, and gh#1366 is about those two agreeing.
 *
 * @task gh#1366
 */
const READINESS_GATE_EXIT_CODE = 6;

const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description: 'Build the canonical Release Plan envelope and persist status=planned (T9525)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Candidate release version (e.g. v2026.6.0 or 2026.6.0)',
      required: true,
    },
    epic: {
      type: 'string',
      description: 'Epic task ID — children (or leaf Epic itself per ADR-073) are candidates',
      required: false,
    },
    saga: {
      type: 'string',
      description:
        'Saga task ID — walks task_relations type=groups to aggregate member Epics (ADR-073). Mutually exclusive with --epic/--tasks. (T9838)',
      required: false,
    },
    tasks: {
      type: 'string',
      description:
        'Explicit task-list release scope (comma- or space-separated, e.g. --tasks T9961,T9962 or --tasks T9961 --tasks T9962). Mutually exclusive with --epic/--saga. (T10088)',
      required: false,
    },
    scheme: {
      type: 'string',
      description: 'Versioning scheme: calver | semver | calver-suffix',
    },
    channel: {
      type: 'string',
      description: 'Release channel: latest | beta | alpha | rc | canary',
    },
    'hooks-v1-promotion': {
      type: 'boolean',
      description: 'Require the unified-hooks pilot for this stable promotion',
    },
    'hooks-v1-waiver': {
      type: 'string',
      description:
        'Audited reason to ship a source change that opens the hooks-v1 gate without the promotion',
    },
    hotfix: {
      type: 'boolean',
      description: 'Mark plan as release_kind=hotfix',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Compute plan + envelope without writing the plan file or DB row',
    },
    'no-changelog': {
      type: 'boolean',
      description:
        'Skip CHANGELOG.md auto-write (default: write/replace the ## [<version>] section). (T9838)',
    },
    'skip-readiness': {
      type: 'boolean',
      description:
        'Skip the release-readiness preflight check (default: run check). Use only in emergency. (T10459)',
    },
  },
  async run({ args }) {
    // T10459 — release-readiness gate.
    //
    // gh#1366: the readiness result is a VALUE and must be branched on. The
    // previous code awaited this call and fell through on failure, under a
    // comment asserting the callee "exits on failure" — it never did. So a
    // failed gate still planned the release and wrote `success: true`, while
    // the exitCode it had set surfaced as rc=1 at the process boundary. Two
    // readings of one run that disagree, and BOTH are consumed by automation:
    // release-prepare.yml gates on the exit code, CLEO-INJECTION.md tells
    // every agent to gate on the envelope.
    if (args['skip-readiness'] !== true) {
      const { runSpawnReadinessHygieneCli } = await import(
        '@cleocode/core/hygiene/validate-spawn-readiness.js'
      );
      // T13322: the report goes to stderr; stdout carries only the envelope (ADR-086).
      const readiness = await runSpawnReadinessHygieneCli(
        undefined,
        undefined,
        (line) => console.error(line), // json-stream-hygiene-allowed: human readiness report; stdout is the envelope (ADR-086)
      );
      if (readiness.hasBlockingFailure) {
        const failed = readiness.gates.filter((g) => !g.passed && g.severity === 'error');
        const timedOut = failed.filter((g) => g.reason === 'timeout').map((g) => g.name);
        cliError(
          `Release readiness failed: ${readiness.blockingGates.join(', ')}. No plan was written.`,
          READINESS_GATE_EXIT_CODE,
          {
            name: 'E_READINESS_GATE_FAILED',
            // gh#1367: a gate that timed out found nothing wrong — telling the
            // operator to go repair the artifact would send them after a defect
            // that does not exist.
            fix:
              timedOut.length > 0
                ? `${timedOut.join(', ')} timed out rather than finding a problem — re-run, raise the gate timeout, or pass --skip-readiness.`
                : 'Fix the gates listed above, or pass --skip-readiness to bypass the preflight (emergency use only).',
            details: {
              gates: failed.map((g) => ({
                name: g.name,
                reason: g.reason ?? 'validation',
                message: g.message,
              })),
              checkedAt: readiness.checkedAt,
            },
          },
          { operation: 'release.plan' },
        );
        process.exit(READINESS_GATE_EXIT_CODE);
      }
    }
    await dispatchFromCli(
      'mutate',
      'release',
      'plan',
      {
        version: args.version,
        epicId: args.epic,
        sagaId: args.saga,
        taskIds: parseTaskScopeArg(args.tasks),
        scheme: args.scheme as string | undefined,
        channel: args.channel as string | undefined,
        hotfix: args.hotfix === true,
        hooksV1Promotion: args['hooks-v1-promotion'] === true,
        ...(typeof args['hooks-v1-waiver'] === 'string'
          ? { hooksV1Waiver: args['hooks-v1-waiver'] }
          : {}),
        dryRun: args['dry-run'] === true,
        writeChangelog: !negatedFlag(args, 'changelog'),
      },
      { command: 'release' },
    );
  },
});

function parseTaskScopeArg(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const taskIds = raw.flatMap((part) =>
    String(part)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return taskIds.length > 0 ? taskIds : undefined;
}

/**
 * cleo release open <version> — Phase 3 of the new release pipeline (T9530).
 *
 * Consumes `.cleo/release/<version>.plan.json`, dispatches the
 * `release-prepare.yml` workflow via `gh workflow run`, and UPDATEs the
 * `releases` row's status to `pr-opened`. Implements SPEC-T9345 §4.3.
 *
 * @task T9530
 * @epic T9494
 * @spec SPEC-T9345 §4.3
 */
const openCommand = defineCommand({
  meta: {
    name: 'open',
    description: 'Dispatch release-prepare workflow + transition releases.status to pr-opened',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (e.g. v2026.6.0)',
      required: true,
    },
    workflow: {
      type: 'string',
      description: 'Workflow file to dispatch (default: release-prepare.yml)',
    },
    watch: {
      type: 'boolean',
      description: 'Poll gh run watch until the run reaches a terminal state',
    },
    'commit-plan': {
      type: 'boolean',
      description:
        'Commit the plan file to the active branch before dispatching (DEFAULT). The workflow cannot regenerate a task- or epic-scoped plan on the runner — the task store is untracked — so the committed plan is the only path that can succeed (T12309). After a release-plan PR has merged, pass --no-commit-plan: the plan on the default branch is verified (read from there when this checkout lacks it) and dispatched by its sha256 (T13050). Either way the dispatch carries the verified preflight skips (T13140).',
      default: true,
    },
    // T12089: the workflow regenerates the plan when no committed plan is
    // supplied, and `cleo release plan` requires a scope — so one of these must
    // ride along or the dispatched run dies at "Prepare bump-PR".
    epic: {
      type: 'string',
      description: 'Epic task ID forwarded as the plan scope (e.g. T9999)',
    },
    tasks: {
      type: 'string',
      description: 'Comma-separated task IDs forwarded as the plan scope (task-scoped release)',
    },
    // T13825: the single release PR.
    ref: {
      type: 'string',
      description:
        'Dispatch on this branch instead of the default branch: release/plan-<version>, holding the plan + CHANGELOG commit on top of it, so the bump PR carries the plan too. Implies --no-commit-plan; preflight skips carry over only when the branch adds release-plan files alone (T13825)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'release',
      'open',
      {
        version: args.version,
        workflow: args.workflow as string | undefined,
        watch: args.watch === true,
        // citty synthesises `--no-commit-plan` for a boolean with `default: true`
        // and delivers it as `commit-plan: false`, so the negation needs no arg
        // of its own — declaring one listed it twice in `--help`.
        commitPlan: args['commit-plan'] !== false,
        epic: args.epic as string | undefined,
        tasks: args.tasks as string | undefined,
        ref: args.ref as string | undefined,
      },
      { command: 'release' },
    );
  },
});

/**
 * cleo release reconcile <version> — v2 reconcile verb (T9526 / SPEC-T9345 §4.4).
 *
 * Post-publish: backfills the 11 provenance tables (commits, task_commits,
 * commit_files, pull_requests, pr_commits, pr_tasks, releases, release_commits,
 * release_changes, release_artifacts, brain_release_links) from git log and
 * gh api. Single SQLite transaction, UPSERT-everywhere, full idempotency.
 *
 * Coexists with the legacy 4-step pipeline reconcile (`releaseReconcile`).
 * The legacy path stays available via the dispatch handler for backward
 * compatibility; the CLI routes to v2.
 */
const reconcileCommand = defineCommand({
  meta: {
    name: 'reconcile',
    description: 'Reconcile a published release: backfill the 11 provenance tables',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Version string (e.g. v2026.6.0)',
      required: true,
    },
    'from-workflow': {
      type: 'boolean',
      description: 'Indicates invocation from release-publish.yml (affects logging only)',
    },
    rollback: {
      type: 'boolean',
      description: 'Reconcile a rollback rather than a publish (deferred to T9528)',
    },
    /**
     * T11977 / DHQ-080: tag-driven path dry-run.
     *
     * When the release plan file is absent (tag-driven publish with no prior
     * `cleo release plan`), `--dry-run` synthesises the minimal plan from the
     * git tag + CHANGELOG.md + merged-PR history and prints the derivation
     * WITHOUT writing to the DB. Safe to run against the live project — produces
     * no side effects.
     */
    'dry-run': {
      type: 'boolean',
      description:
        'On tag-driven path (no plan file): synthesise and print the plan derivation without writing to DB',
    },
    json: { type: 'boolean', description: 'Emit LAFS envelope' },
  },
  async run({ args }) {
    const result = await release.releaseReconcileV2(args.version, {
      fromWorkflow: args['from-workflow'] === true,
      rollback: args.rollback === true,
      dryRun: args['dry-run'] === true,
    });
    // releaseReconcileV2 returns an EngineResult discriminated union
    // ({success:true,data} | {success:false,error}). Passing the union
    // directly to cliOutput would double-wrap into {success:true,
    // data:{success:false,error}}. Unwrap to surface the inner result
    // as the canonical CLI envelope (T9686-A bug A3).
    if (result.success) {
      cliOutput(result.data, { command: 'release', operation: 'release.reconcile' });
      return;
    }
    cliError(
      result.error.message,
      result.error.code,
      {
        name: result.error.code,
        ...(result.error.details ? { details: result.error.details } : {}),
        ...(result.error.fix ? { fix: result.error.fix } : {}),
      },
      { operation: 'release.reconcile' },
    );
    process.exit(1);
  },
});

/**
 * Root release command group — release lifecycle management.
 *
 * Surfaces the SPEC-T9345 4-verb pipeline (`plan`, `open`, `reconcile`,
 * `rollback`) as the canonical entry points, plus the `ship-e2e-smoke`
 * one-shot walker that validates the full plan → open → wait-PR →
 * wait-tag → verify-npm flow (dry-run by default; `--execute` to run for
 * real). The legacy `start`, `verify`, `publish`, and `ship` shim verbs
 * were deleted (T9540 + T10103); see `docs/reference/verb-matrix.md` for
 * the post-cleanup state-transition map.
 *
 * Dispatches to `release.*` for the new verbs.
 *
 * @task T9540 — Phase 6 cleanup
 * @task T10103 — deleted ship shim + added ship-e2e-smoke
 * @spec SPEC-T9345 §12
 */
/**
 * cleo release cut <version> — one-command release (T14102). Tags the newest
 * default-branch commit with green CI; the tag push starts release.yml, which
 * writes the CHANGELOG from changesets, publishes, and opens the CHANGELOG +
 * version PR. `--dry-run` shows the commit, notes, packages and task status.
 *
 * @task T14102
 */
const cutCommand = defineCommand({
  meta: {
    name: 'cut',
    description:
      'Release from the newest default-branch commit with green CI: report it (commit, notes, packages, task status) and print the confirm command; with --yes, tag it, and release.yml writes the notes from changesets and publishes (no plan PR, no bump PR). (T14102, D11212)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (accepts v2026.10.28 or 2026.10.28)',
      required: true,
    },
    sha: {
      type: 'string',
      description: 'Pin the commit instead of the newest green one; it must itself be green',
    },
    lead: {
      type: 'string',
      description:
        'Markdown file that leads the notes (Update now + Highlights); stored in the tag',
    },
    'dry-run': {
      type: 'boolean',
      description: 'Report the commit, notes, packages and tasks without creating the tag',
    },
    yes: {
      type: 'boolean',
      description:
        'Create the tag (D11212): asks you to type the version on the terminal (/dev/tty), or uses a standing release authorization (T14141) or the release.agentCut setting (cleo config set release.agentCut canary --scope global, T14170). Without it the cut only reports and prints the confirm command',
    },
    'allow-in-flight': {
      type: 'boolean',
      description:
        "Cut even while a lower tag's release.yml run is still in progress; its entries repeat in these notes (T14184)",
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'release',
      'cut',
      {
        version: args.version,
        ...(typeof args.sha === 'string' ? { sha: args.sha } : {}),
        ...(typeof args.lead === 'string' ? { lead: args.lead } : {}),
        dryRun: args['dry-run'] === true,
        yes: args.yes === true,
        allowInFlight: args['allow-in-flight'] === true,
      },
      { command: 'release' },
    );
  },
});

/**
 * cleo release write-changelog <version> — write the `## [VERSION]` section
 * from the changesets since the previous tag, led by the tag annotation. Run
 * by release.yml on the tagged checkout; an existing section is left alone.
 *
 * @task T14102
 */
const writeChangelogCommand = defineCommand({
  meta: {
    name: 'write-changelog',
    description:
      'Write the CHANGELOG.md section for a version from the changesets added since the previous release tag (used by release.yml for `release cut`). (T14102)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (accepts v2026.10.28 or 2026.10.28)',
      required: true,
    },
    ref: {
      type: 'string',
      description: 'Commit the release was cut from (default: tag v<version>, else HEAD)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'release',
      'write-changelog',
      { version: args.version, ...(typeof args.ref === 'string' ? { ref: args.ref } : {}) },
      { command: 'release' },
    );
  },
});

/**
 * cleo release verify-tag <version> — refuse to publish a tag that is not a
 * green first-parent commit of the default branch (run by release.yml).
 *
 * @task T14102
 */
const verifyTagCommand = defineCommand({
  meta: {
    name: 'verify-tag',
    description:
      'Check that the release tag points at a first-parent commit of origin/main whose required checks are green on its push run (used by release.yml before publishing). (T14102)',
  },
  args: {
    version: {
      type: 'positional',
      description: 'Release version (accepts v2026.10.28 or 2026.10.28)',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'release',
      'verify-tag',
      { version: args.version },
      { command: 'release' },
    );
  },
});

/**
 * cleo release authorize — owner-signed standing release authorization that
 * lets a non-interactive `release cut --yes` tag (T14141 · D11215).
 *
 * @task T14141
 */
const authorizeCommand = defineCommand({
  meta: {
    name: 'authorize',
    description:
      'Grant or --revoke (owner only: TTY + owner-auth password), or --list, a standing release authorization that lets an agent run `cleo release cut --yes` for a scope (canary|prerelease|stable|version) until it expires (at most 30d). Grants and revocations are signed with the enrolled owner key and the revocation count is sealed in .cleo/owner-settings.json; commit that file. Limit: an agent running as your OS user that also rolls back the committed owner-settings.json is not detectable locally (the same trust boundary as the override cap). (T14141)',
  },
  args: {
    scope: { type: 'string', description: 'canary, prerelease, stable, or one exact version' },
    expires: { type: 'string', description: 'Lifetime: 30m, 24h, 7d (at most 30d)' },
    reason: {
      type: 'string',
      description: 'Why the owner grants it (recorded as an owner decision)',
    },
    uses: { type: 'string', description: 'Optional cap on cuts it allows (default: no limit)' },
    revoke: { type: 'string', description: 'Revoke the grant with this id' },
    list: { type: 'boolean', description: 'List grants and their state' },
  },
  async run({ args }) {
    const { runReleaseAuthorize } = await import('../lib/release-authorize.js');
    await runReleaseAuthorize({
      ...(typeof args.scope === 'string' ? { scope: args.scope } : {}),
      ...(typeof args.expires === 'string' ? { expires: args.expires } : {}),
      ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      ...(typeof args.uses === 'string' ? { uses: args.uses } : {}),
      ...(typeof args.revoke === 'string' ? { revoke: args.revoke } : {}),
      list: args.list === true,
    });
  },
});

/**
 * cleo release record — what a project needs to run a release and to undo it,
 * for any project, also one that publishes no package.
 *
 * @task T16551
 */
const recordCommand = defineCommand({
  meta: {
    name: 'record',
    description:
      'Record what running and undoing a release takes, for any project: live version, targets, commit, build file, approval, smoke result, restart, rollback, data checks, follow-ups. --live marks it as the live release and needs its rollback. Runs nothing itself. It syncs to other devices: no secrets, no local paths',
  },
  args: {
    version: { type: 'positional', description: 'Release version', required: true },
    data: {
      type: 'string',
      description:
        'JSON with any of: liveVersion, targets[], commit, buildFile, publishedAt, approval{by,how}, smoke, restart, rollback{command,target} or {none}, dataChecks[], followUps[] (task ids or text), extra{} for fields of your own. A given field replaces the stored one, null clears it',
    },
    live: {
      type: 'boolean',
      description: 'It is live now. cleo resume and the lead board then show it',
    },
  },
  async run({ args }) {
    let data: ReleaseRecordInput | null = null;
    try {
      data = JSON.parse(args.data ?? '{}');
    } catch {
      // reported below, together with JSON that is no object
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      cliError('--data must be a JSON object', 6, { name: 'E_VALIDATION' });
      process.exitCode = 6;
      return;
    }
    const { recordRelease } = await import('@cleocode/core/release/release-record.js');
    cliOutput(await recordRelease(getProjectRoot(), args.version, data, args.live === true), {
      command: 'release',
      operation: 'release.record',
    });
  },
});

export const releaseCommand = defineCommand({
  meta: {
    name: 'release',
    description:
      'Release lifecycle management — 4-verb pipeline: plan → open → reconcile / rollback. ' +
      'Use `ship-e2e-smoke` for end-to-end validation (dry-run by default).',
  },
  subCommands: {
    // Canonical SPEC-T9345 4-verb pipeline — list these first so `--help`
    // surfaces them as the documented default.
    // T14102 — one-command release; plan/open stay one release as fallback (T14114).
    cut: cutCommand,
    'write-changelog': writeChangelogCommand,
    'verify-tag': verifyTagCommand,
    authorize: authorizeCommand,
    plan: planCommand,
    open: openCommand,
    reconcile: reconcileCommand,
    rollback: rollbackCommand,
    record: recordCommand,
    // End-to-end smoke walker — see docs/reference/verb-matrix.md.
    'ship-e2e-smoke': shipE2eSmokeCommand,
    // Read-only helpers — not deprecated.
    list: listCommand,
    show: showCommand,
    cancel: cancelCommand,
    'pr-status': prStatusCommand,
    channel: channelCommand,
    'rollback-full': rollbackFullCommand,
    // T9937 — canonical CHANGELOG.md header validator (Saga T9862).
    'validate-changelog': validateChangelogCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
