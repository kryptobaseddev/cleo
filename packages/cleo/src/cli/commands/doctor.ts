/**
 * CLI doctor command - system diagnostics.
 * Delegates via dispatch to admin.health handler.
 * --full flag runs operational smoke tests across all domains.
 * --hooks flag shows the cross-provider hook support matrix via CAAMP.
 * --scan-rogue-cleo-dirs scans for rogue .cleo/ dirs inside sub-packages.
 * --quarantine-rogue-cleo-dirs moves rogue .cleo/ dirs to quarantine.
 * @task T4454
 * @task T4795
 * @task T4903
 * @task T5243
 * @task T130
 * @task T167
 * @task T1868
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InvariantAuditResult } from '@cleocode/contracts';
import type { HookMatrixResult } from '@cleocode/core';
import { renderInvariantAuditLines } from '@cleocode/core/doctor/invariant-audit-render.js';
import { pushWarning } from '@cleocode/core/output';
import { getProjectRoot } from '@cleocode/core/project-scope';
import {
  quarantineRogueCleoDir,
  scanRogueCleoDirs,
} from '@cleocode/core/system/rogue-cleo-detector.js';
import { defineCommand } from 'citty';
import { dispatchFromCli, dispatchRaw } from '../../dispatch/adapters/cli.js';
import { isSubCommandDispatch } from '../lib/subcommand-guard.js';
import { createDoctorProgress } from '../progress.js';
import { cliError, cliOutput, humanLine } from '../renderers/index.js';
import { doctorAcBindingsCommand } from './doctor-ac-bindings.js';
import { doctorAcceptanceDriftCommand } from './doctor-acceptance-drift.js';
import { doctorCredentialsCommand } from './doctor-credentials.js';
import { doctorDbSubstrateCommand } from './doctor-db-substrate.js';
import { doctorDepCyclesCommand } from './doctor-dep-cycles.js';
import { doctorExodusCommand } from './doctor-exodus.js';
import { doctorExodusResidueCommand } from './doctor-exodus-residue.js';
import { doctorFkCheckCommand } from './doctor-fk-check.js';
import { doctorGlobalDeliveryCommand } from './doctor-global-delivery.js';
import { doctorGoalRuntimeCommand } from './doctor-goal-runtime.js';
import { doctorHeavyCommandHookCommand } from './doctor-heavy-command-hook.js';
import { doctorHooksCommand } from './doctor-hooks.js';
import { doctorKnowledgeSubcommand } from './doctor-knowledge.js';
import { doctorLegacyBackupsCommand } from './doctor-legacy-backups.js';
import { doctorLegacyReaperCommand } from './doctor-legacy-reaper.js';
import { doctorManifestRowsCommand } from './doctor-manifest-rows.js';
import { doctorMemoryGuardCommand } from './doctor-memory-guard.js';
import { doctorMigrationsCommand } from './doctor-migrations.js';
import { doctorNexusResidencyCommand } from './doctor-nexus-residency.js';
import { doctorProjectIdentityCommand } from './doctor-project-identity.js';
import { runDoctorProjects } from './doctor-projects.js';
import { doctorRegistryCommand } from './doctor-projects-registry.js';
import { doctorReleaseReadinessCommand } from './doctor-release-readiness.js';
import { doctorRepairCommand } from './doctor-repair.js';
import { doctorRepairStoreCommand } from './doctor-repair-store.js';
import { doctorRowIdentityCommand } from './doctor-row-identity.js';
import { doctorSkillFixturesCommand } from './doctor-skill-fixtures.js';
import { doctorSplitBrainCommand } from './doctor-split-brain.js';
import { doctorSupersededStoreCommand } from './doctor-superseded-store.js';
import { doctorSyncJournalCommand } from './doctor-sync-journal.js';
import { doctorSyncTriggersCommand } from './doctor-sync-triggers.js';
import { doctorToolLocksCommand } from './doctor-tool-locks.js';
import { doctorTwinCollapseCommand } from './doctor-twin-collapse.js';
import { doctorTypeMatrixCommand } from './doctor-type-matrix.js';
import { doctorWorktreeStoresCommand } from './doctor-worktree-stores.js';
import { readMigrationConflicts } from './migrate-agents-v2.js';

// ============================================================================
// T1909: Test-fixture scanner
// ============================================================================

/** One detected fixture row. */
interface FixtureMatch {
  id: string;
  title: string;
  type: string;
  confidence: 'HIGH' | 'MED' | 'LOW';
  rationale: string;
}

const FIXTURE_ID_PATTERNS = [/^E\d+$/, /^T\d+EP$/];

const FIXTURE_TITLE_KEYWORDS = [
  'test epic',
  'with no files',
  'standalone epic',
  'fixture',
] as const;

/**
 * Scan tasks.db for rows matching fixture heuristics.
 * Uses the same patterns as computeActiveEpics (T1894) but scans all task types.
 *
 * @task T1909
 */
async function scanTestFixturesInProd(projectRoot: string): Promise<FixtureMatch[]> {
  type NativeDb = { prepare: (sql: string) => { all: (arg?: string) => unknown[] } };
  const { getDb, getNativeDb } = await import('@cleocode/core/store/sqlite.js');
  await getDb(projectRoot);
  const nativeDb = getNativeDb(projectRoot) as NativeDb | null;
  if (!nativeDb) return [];

  const rows = nativeDb
    .prepare("SELECT id, title, type, status FROM tasks WHERE status != 'deleted' LIMIT 2000")
    .all() as Array<{ id: string; title: string; type: string; status: string }>;

  const matches: FixtureMatch[] = [];

  for (const row of rows) {
    const lower = (row.title ?? '').toLowerCase();
    const idPatternMatch = FIXTURE_ID_PATTERNS.some((p) => p.test(row.id));
    const titleKeywordMatch = FIXTURE_TITLE_KEYWORDS.find((kw) => lower.includes(kw));

    if (idPatternMatch) {
      matches.push({
        id: row.id,
        title: row.title ?? '',
        type: row.type ?? '',
        confidence: 'HIGH',
        rationale: `id matches fixture pattern (^E\\d+$ or ^T\\d+EP$)`,
      });
    } else if (titleKeywordMatch) {
      matches.push({
        id: row.id,
        title: row.title ?? '',
        type: row.type ?? '',
        confidence: 'MED',
        rationale: `title contains fixture keyword "${titleKeywordMatch}"`,
      });
    }
  }

  return matches;
}

/**
 * Move matched fixture rows to .cleo/quarantine/ (T1864 pattern — no DELETE).
 * Writes a JSONL quarantine manifest for auditability.
 *
 * @task T1909
 */
async function quarantineTestFixtures(
  projectRoot: string,
  matches: FixtureMatch[],
): Promise<number> {
  if (matches.length === 0) return 0;

  const cleoDir = join(projectRoot, '.cleo');
  const quarantineDir = join(
    cleoDir,
    'quarantine',
    `fixture-scan-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  mkdirSync(quarantineDir, { recursive: true });

  const manifest = matches.map((m) => ({ ...m, quarantinedAt: new Date().toISOString() }));
  writeFileSync(
    join(quarantineDir, 'manifest.jsonl'),
    manifest.map((m) => JSON.stringify(m)).join('\n') + '\n',
  );

  type NativeDbRun = { prepare: (sql: string) => { run: (arg: string) => void } };
  const { getNativeDb } = await import('@cleocode/core/store/sqlite.js');
  const nativeDb = getNativeDb() as NativeDbRun | null;
  if (nativeDb) {
    for (const m of matches) {
      try {
        nativeDb
          .prepare(
            "UPDATE tasks SET labels_json = json_insert(COALESCE(labels_json, '[]'), '$[#]', 'fixture-quarantine'), status = 'cancelled' WHERE id = ?",
          )
          .run(m.id);
      } catch {
        // non-fatal — quarantine manifest is the source of truth
      }
    }
  }

  return matches.length;
}

/**
 * Render the hook matrix as a human-readable provider x event grid.
 *
 * Prints a table with events as rows and provider IDs as columns,
 * then a coverage summary line at the bottom.
 *
 * @param data - Hook matrix result from CAAMP
 */
function renderHookMatrixHuman(data: HookMatrixResult): void {
  const { events, providers, matrix, summary, caampVersion, detectedProvider } = data;

  humanLine(`\nProvider Hook Matrix (CAAMP ${caampVersion} canonical taxonomy)\n`);

  if (detectedProvider) {
    humanLine(`Detected provider: ${detectedProvider}\n`);
  }

  if (providers.length === 0) {
    humanLine('No providers found in CAAMP registry.');
    return;
  }

  const EVENT_COL = Math.max(...events.map((e) => e.length), 'Event'.length);
  const provCols = providers.map((p) => Math.max(p.length, 5));

  const headerParts = [
    'Event'.padEnd(EVENT_COL),
    ...providers.map((p, i) => p.padEnd(provCols[i]!)),
  ];
  humanLine(`  ${headerParts.join('  ')}`);

  const sepParts = ['-'.repeat(EVENT_COL), ...provCols.map((w) => '-'.repeat(w))];
  humanLine(`  ${sepParts.join('  ')}`);

  for (const event of events) {
    const cells = providers.map((p, i) => {
      const supported = matrix[event]?.[p] === true;
      const symbol = supported ? '\u2713' : '-';
      return symbol.padEnd(provCols[i]!);
    });
    humanLine(`  ${event.padEnd(EVENT_COL)}  ${cells.join('  ')}`);
  }

  humanLine('');
  const coverageParts = summary.map(
    (s) => `${s.providerId} ${s.supportedCount}/${s.totalCanonical} (${s.coverage}%)`,
  );
  humanLine(`Coverage: ${coverageParts.join(', ')}\n`);
}

/**
 * Render the invariant-registry audit result by delegating to the core
 * line-builder and emitting each line via `humanLine`.
 *
 * The actual rendering logic lives in
 * `@cleocode/core/doctor/invariant-audit-render.js` so the CLI Boundary
 * lint (T10076) stays satisfied — this thin wrapper is < 10 LOC.
 *
 * @task T10340
 * @epic T10327
 * @saga T10326
 */
function renderInvariantAuditHuman(result: InvariantAuditResult): void {
  for (const line of renderInvariantAuditLines(result)) {
    humanLine(line);
  }
}

/**
 * Root doctor command — run system diagnostics and health checks.
 *
 * Global output flags (--json, --human, --quiet) are declared in args so
 * citty parses them directly. This replaces the Commander.js optsWithGlobals()
 * pattern that is unavailable in native citty commands.
 */
export const doctorCommand = defineCommand({
  meta: { name: 'doctor', description: 'Run system diagnostics and health checks' },
  subCommands: {
    knowledge: doctorKnowledgeSubcommand,
    // T10307 / Saga T10281 / Epic T10282 — DB-substrate walker
    'db-substrate': doctorDbSubstrateCommand,
    // T10309 / Saga T10281 / Epic T10282 — Legacy-backup walker
    'legacy-backups': doctorLegacyBackupsCommand,
    // T12131 — the reaper that kills live Codex sessions
    'legacy-reaper': doctorLegacyReaperCommand,
    // T12128 — task ids that fail the write-path validator.
    // Loaded on dispatch so it adds nothing to `cleo doctor`'s startup graph (gate 39).
    'malformed-ids': async () =>
      (await import('./doctor-malformed-ids.js')).doctorMalformedIdsCommand,
    // T12796 — the migration journal of each store (read-only; the live journal count)
    migrations: doctorMigrationsCommand,
    // T12686 — manifest rows whose metadata violates the stored field contract (+ --repair/--rollback)
    'manifest-rows': doctorManifestRowsCommand,
    // T12095 — pre-dual-scope store files still on disk under their old LIVE names
    'superseded-store': doctorSupersededStoreCommand,
    // T12535 — twin collapses (bare schema_meta / sticky_tags → prefixed twins): report + --retry
    'twin-collapse': doctorTwinCollapseCommand,
    // T12460 — project stores stranded inside CLEO worktrees (read-only report)
    'worktree-stores': doctorWorktreeStoresCommand,
    worktrees: async () => (await import('./doctor-worktrees.js')).doctorWorktreesCommand,
    // T12097 — machine-wide guard for test runs started OUTSIDE cleo verify
    'memory-guard': doctorMemoryGuardCommand,
    // T13435 — machine + project health: ranked findings with exact remedies (read-only)
    system: async () => (await import('./doctor-system.js')).doctorSystemCommand,
    // T15350 — macOS Spotlight indexing audit across high-churn CLEO/agent/dev paths (read-only).
    // Loaded on dispatch so it adds nothing to `cleo doctor`'s startup graph (gate 39).
    spotlight: async () => (await import('./doctor-spotlight.js')).doctorSpotlightCommand,
    // T15780 — workers in flight at the last unclean stop with SHA, heartbeat, failure kind, outcome.
    // Loaded on dispatch so it adds nothing to `cleo doctor`'s startup graph (gate 39).
    workers: async () => (await import('./doctor-workers.js')).doctorWorkersCommand,
    // T13124 — the heavy-command hook per agent harness in use (+ --fix installs it)
    'goal-runtime': doctorGoalRuntimeCommand,
    // T14980 — the host's one AgentMBX install + agentmbx doctor --json (read-only)
    agentmbx: async () => (await import('./doctor-agentmbx.js')).doctorAgentMbxCommand,
    // T14995 — branch, worktree and PR task bindings: drift report + dry-run repair (--apply)
    bindings: async () => (await import('./doctor-bindings.js')).doctorBindingsCommand,
    'heavy-command-hook': doctorHeavyCommandHookCommand,
    hooks: doctorHooksCommand,
    // T12353 · T12716 — tracked .cleo/project.json / project-id vs project-info.json (+ --resolve migrate / re-key)
    'project-identity': doctorProjectIdentityCommand,
    // T12596 · T12598 — ~/.cleo, the global hub and every harness skill install must resolve
    'global-delivery': doctorGlobalDeliveryCommand,
    // T13231 — the explicit from-scratch row-identity refill (dry run; --refill --apply)
    'row-identity': doctorRowIdentityCommand,
    // T12987 — repair diff of suspect sync tables (read-only plan; + --repair)
    'sync-journal': doctorSyncJournalCommand,
    // T12754 — project store triggers incl. ones referencing missing objects (+ --repair)
    'sync-triggers': doctorSyncTriggersCommand,
    // T12645 — caamp test fixtures left in the real skills root (quarantine with a receipt)
    'skill-fixtures': doctorSkillFixturesCommand,
    // T12471 — machine-wide registry integrity: rebind moved by id, flag split/missing/temp
    projects: doctorRegistryCommand,
    // T12329 — import rows only a diverged store copy has, under new ids (dry-run first)
    'split-brain': doctorSplitBrainCommand,
    // T12157 — the two acceptance stores (json column vs text+child rows) must agree
    'acceptance-drift': doctorAcceptanceDriftCommand,
    // T12790 — evidence bindings whose AC row is gone (no FK): report + --fix (audited)
    'ac-bindings': doctorAcBindingsCommand,
    // T14635 — text acceptance stored as typed gate JSON (dry run; --apply converts).
    // Loaded on dispatch so it adds nothing to `cleo doctor`'s startup graph (gate 39).
    'gate-text': async () => (await import('./doctor-gate-text.js')).doctorGateTextCommand,
    // T12886 — stored task dependency cycles + repair plan (read-only)
    'dep-cycles': doctorDepCyclesCommand,
    // T14096 — parent/child type-matrix violations: plan, --apply with a receipt, --rollback
    'type-matrix': doctorTypeMatrixCommand,
    // T12158 — tables nexus resolves by bare name must actually live where it assumes
    'nexus-residency': doctorNexusResidencyCommand,
    // T12113 (gh#1222) — evidence-tool semaphore holders + orphan reaping
    'tool-locks': doctorToolLocksCommand,
    // T12326 — project credentials still keyed by project PATH (+ --fix re-keys)
    credentials: doctorCredentialsCommand,
    // T11777 / Saga T11242 / Epic T11249 — exodus stranded-residue check (+ --fix)
    'exodus-residue': doctorExodusResidueCommand,
    // T11837 / Saga T11242 / Epic T11833 — read-only exodus health report
    'exodus-health': doctorExodusCommand,
    // T11530 / Saga T11242 / Epic T11249 — consolidated FK integrity check
    'fk-check': doctorFkCheckCommand,
    // T11829 / Saga T11242 / Epic T11833 — DHQ-060 malformed-DB repair entry point
    repair: doctorRepairCommand,
    'repair-store': doctorRepairStoreCommand,
    // T10458 / Saga T10431 / Epic T10436 — Release-readiness preflight
    'release-readiness': doctorReleaseReadinessCommand,
  },
  args: {
    detailed: {
      type: 'boolean',
      description: 'Show detailed health check results',
    },
    comprehensive: {
      type: 'boolean',
      description: 'Run comprehensive doctor report',
    },
    full: {
      type: 'boolean',
      description: 'Run operational smoke tests across all domains',
    },
    fix: {
      type: 'boolean',
      description: 'Auto-fix failed checks',
    },
    coherence: {
      type: 'boolean',
      description: 'Run coherence check across task data',
    },
    hooks: {
      type: 'boolean',
      description: 'Show cross-provider hook support matrix (CAAMP canonical taxonomy)',
    },
    'all-projects': {
      type: 'boolean',
      description: 'Probe DB + config health for every registered project (nexus.db)',
    },
    'ignore-unreachable': {
      type: 'boolean',
      description: 'When used with --all-projects, exit 1 instead of 2 on unreachable projects',
    },
    'scan-rogue-cleo-dirs': {
      type: 'boolean',
      description:
        'Scan for rogue .cleo/ directories inside sub-packages and print forensic report',
    },
    'quarantine-rogue-cleo-dirs': {
      type: 'boolean',
      description:
        'Move all rogue .cleo/ sub-package directories to .cleo/quarantine/ (never deletes)',
    },
    'scan-stray-nexus-dbs': {
      type: 'boolean',
      description: 'Scan ~/.local/share/cleo/ for orphaned nexus.db files and print report (T9052)',
    },
    'audit-worktrees': {
      type: 'boolean',
      description:
        'Audit orphaned agent worktree directories and report what cleo gc worktrees would remove (T9043)',
    },
    /**
     * T9790: list orphan `.cleo/` directories under
     * `<projectRoot>/.claude/worktrees/` with full provenance. Read-only.
     */
    'audit-worktree-orphans': {
      type: 'boolean',
      description:
        'List orphan .cleo/ directories under .claude/worktrees/ (T9790, fallout from T9550/T9580)',
    },
    /**
     * T9962: timeout in seconds for --audit-worktree-orphans and
     * --prune-worktree-orphans. On expiry the scan returns a partial result.
     * Default: 30 seconds.
     */
    timeout: {
      type: 'string',
      description:
        'Timeout in seconds for worktree-orphan audit/prune scan (default: 30). ' +
        'Partial results are returned on expiry.',
    },
    /**
     * T9962: per-level fan-out cap for --audit-worktree-orphans.
     * Default: 500.
     */
    'max-entries-per-level': {
      type: 'string',
      description:
        'Per-level entry hard-stop for worktree-orphan scan (default: 500). ' +
        'Scan aborts with partial result when exceeded.',
    },
    /**
     * T9790: archive then remove every orphan reported by
     * `--audit-worktree-orphans`. Combine with `--dry-run` to preview
     * without touching the filesystem.
     */
    'prune-worktree-orphans': {
      type: 'boolean',
      description: 'Archive then remove orphan .cleo/ directories under .claude/worktrees/ (T9790)',
    },
    'audit-temp': {
      type: 'boolean',
      description:
        'Audit orphaned CLEO-generated temp directories and report what cleo gc temp would remove (T9043)',
    },
    /**
     * T10119: audit every Saga (`type='epic'` + `label='saga'`) for
     * ADR-073 §1.2 invariant violations (I5/I7 + depth ladder) and
     * auto-close drift. Read-only; non-zero exit when any I-invariant
     * fails so the check is CI-gateable.
     *
     * As of T10340 (R6), `--audit-sagas` is a focused alias on top of
     * `--audit-invariants` — it filters the registry walk to ADR-073
     * only. The implementation re-uses the central walker so the two
     * surfaces stay in lock-step.
     *
     * @task T10119
     * @task T10340
     * @saga T10113
     * @epic T10209
     */
    'audit-sagas': {
      type: 'boolean',
      description:
        'Audit every Saga for ADR-073 §1.2 invariant violations (I5/I7/depth) + auto-close drift — focused alias on top of --audit-invariants (T10119, T10340)',
    },
    /**
     * T10340: walk the central `INVARIANTS_REGISTRY` and audit every
     * registered invariant against the project's current state.
     *
     * Output groups violations by ADR + severity and includes an
     * actionable repair command per violation. Supports `--json` for
     * machine consumption. Exit code is non-zero when any
     * `severity:'error'` violation is observed.
     *
     * @task T10340 — R6
     * @epic T10327 — E-INVARIANT-REGISTRY-SSOT
     * @saga T10326 — SG-SUBSTRATE-RECONCILIATION
     */
    'audit-invariants': {
      type: 'boolean',
      description:
        'Walk the central INVARIANTS_REGISTRY and audit every registered invariant — groups by ADR + severity with repair commands (T10340 / Saga T10326 R6)',
    },
    /**
     * T9983: migrate the worktree-include file location from
     * `<root>/.cleo/worktree-include` (legacy) to `<root>/.worktreeinclude`
     * (canonical, matches Claude Code Desktop + worktrunk-core). Backs the
     * legacy file up to `.cleo/backups/worktree-include-<iso>.bak` before
     * removing it from the legacy path. Combine with `--dry-run` to preview.
     */
    'migrate-worktree-include': {
      type: 'boolean',
      description:
        'Migrate <root>/.cleo/worktree-include (legacy) → <root>/.worktreeinclude (canonical, T9983). ' +
        'Combine with --dry-run to preview.',
    },
    /**
     * T11489 — DHQ-037/019: detect and auto-heal a leaked `core.worktree` key
     * in the shared `.git/config`. Reports E_WT_CONFIG_LEAK when found; heals
     * automatically unless `--dry-run` is passed.
     */
    'check-worktree-config': {
      type: 'boolean',
      description:
        'Detect and auto-heal a leaked core.worktree key in .git/config (T11489 / DHQ-037). ' +
        'Combine with --dry-run to report without healing.',
    },
    'dry-run': {
      type: 'boolean',
      description:
        'With --quarantine-rogue-cleo-dirs, --scan-stray-nexus-dbs, or --check-worktree-config: ' +
        'print what would be done without acting',
    },
    /**
     * Show brain.db health dashboard (T1908 / BBTT-W2-4).
     * Aggregates 8 named flags: row counts, dedup ratio, last consolidation,
     * recency violations, learnings ratio, pattern bloat, fixture pollution,
     * daemon liveness. Exits 1 on any P0 flag failure.
     */
    brain: {
      type: 'boolean',
      description: 'Show brain.db health dashboard with 8 named BBTT flags (T1908)',
    },
    /**
     * T1909 / BBTT-W3-3: Scan tasks.db for test-fixture rows using heuristics.
     *
     * Detects rows matching: id ^E\d+$, id ^T\d+EP$, or title containing
     * "Test Epic", "with no files", "standalone epic", "fixture".
     * Reports each match with a confidence score (HIGH/MED/LOW).
     *
     * Pass --quarantine to move matched rows to .cleo/quarantine/
     * (T1864 pattern — NEVER deletes). Dry-run by default.
     */
    'scan-test-fixtures-in-prod': {
      type: 'boolean',
      description: 'Scan tasks.db for test-fixture rows using heuristics (T1909)',
    },
    quarantine: {
      type: 'boolean',
      description:
        'With --scan-test-fixtures-in-prod: move matches to .cleo/quarantine/ (no delete)',
    },
    // Global output format flags — read directly from args (no optsWithGlobals in citty)
    json: {
      type: 'boolean',
      description: 'Output as JSON',
    },
    human: {
      type: 'boolean',
      description: 'Force human-readable output',
    },
    quiet: {
      type: 'boolean',
      description: 'Suppress non-essential output',
    },
  },
  async run({ args, cmd, rawArgs }) {
    // T10307: when a registered subcommand (e.g. `db-substrate`) is being
    // dispatched, citty fires the parent's `run()` AFTER the child runs.
    // Early-return so the child's envelope is the only output on stdout.
    if (isSubCommandDispatch(rawArgs, cmd.subCommands)) return;

    const isHuman = args.human === true || (!!process.stdout.isTTY && args.json !== true);
    const progress = createDoctorProgress(isHuman);

    progress.start();

    try {
      // T11489 — DHQ-037/019: detect + auto-heal leaked core.worktree in .git/config
      if (args['check-worktree-config']) {
        const { execFileSync: execFile } = await import('node:child_process');
        const { join: pathJoin } = await import('node:path');
        const { existsSync } = await import('node:fs');
        const { detectAndHealCoreWorktreeLeak } = await import('@cleocode/worktree');
        const projectRoot = getProjectRoot();
        // Derive git root from project root (git rev-parse --show-toplevel).
        let gitRoot = projectRoot;
        try {
          gitRoot = execFile('git', ['rev-parse', '--show-toplevel'], {
            cwd: projectRoot,
            encoding: 'utf-8' as const,
            stdio: ['pipe', 'pipe', 'pipe'] as const,
          }).trim();
        } catch {
          // Use projectRoot as fallback.
        }
        const isDryRun = args['dry-run'] === true;
        progress.step(0, 'Checking for leaked core.worktree in .git/config');

        if (isDryRun) {
          // Dry-run: probe only, do not heal.
          const gitConfigPath = pathJoin(gitRoot, '.git', 'config');
          let leakedValue: string | undefined;
          if (existsSync(gitConfigPath)) {
            try {
              leakedValue =
                execFile('git', ['config', '--file', gitConfigPath, '--get', 'core.worktree'], {
                  encoding: 'utf-8' as const,
                  stdio: ['pipe', 'pipe', 'pipe'] as const,
                }).trim() || undefined;
            } catch {
              // Key absent — no leak.
            }
          }
          const report = {
            gitRoot,
            gitConfigPath,
            leakDetected: !!leakedValue,
            leakedValue,
            healed: false,
            dryRun: true,
            message: leakedValue
              ? `DRY-RUN: core.worktree="${leakedValue}" found — would unset`
              : 'No core.worktree leak detected',
          };
          progress.complete(report.message);
          cliOutput(report, { command: 'doctor', operation: 'doctor.check-worktree-config' });
          if (leakedValue) process.exitCode = 2;
        } else {
          const result = detectAndHealCoreWorktreeLeak(gitRoot);
          const report = {
            gitRoot,
            ...result,
            dryRun: false,
            message: result.leakDetected
              ? result.healed
                ? `E_WT_CONFIG_LEAK healed: removed core.worktree="${result.leakedValue}"`
                : `E_WT_CONFIG_LEAK detected but heal FAILED: ${result.healError}`
              : 'No core.worktree leak detected',
          };
          progress.complete(report.message);
          cliOutput(report, { command: 'doctor', operation: 'doctor.check-worktree-config' });
          if (result.leakDetected && !result.healed) process.exitCode = 1;
        }
        return;
      }

      // T1908 / BBTT-W2-4: brain health dashboard
      if (args.brain) {
        const { computeBrainHealthDashboard } = await import(
          '@cleocode/core/memory/brain-health-dashboard.js'
        );
        const projectRoot = getProjectRoot();
        const dashboard = await computeBrainHealthDashboard(projectRoot);

        cliOutput(dashboard, { command: 'doctor', operation: 'doctor.brain' });

        if (dashboard.hasP0Failure) {
          process.exitCode = 1;
        }
        return;
      }

      // T1909 / BBTT-W3-3: scan tasks.db for test-fixture rows
      if (args['scan-test-fixtures-in-prod']) {
        const projectRoot = getProjectRoot();
        const matches = await scanTestFixturesInProd(projectRoot);
        const dryRun = args['dry-run'] !== false && args.quarantine !== true;

        const quarantined =
          !dryRun && matches.length > 0
            ? await quarantineTestFixtures(projectRoot, matches)
            : undefined;
        cliOutput(
          { matches, dryRun, quarantined },
          { command: 'doctor', operation: 'doctor.scan-test-fixtures' },
        );

        if (matches.some((m) => m.confidence === 'HIGH')) {
          process.exitCode = 1;
        }
        return;
      }

      if (args['all-projects']) {
        progress.step(0, 'Probing registered projects');
        await runDoctorProjects({
          json: args.json === true,
          quiet: args.quiet === true,
          ignoreUnreachable: args['ignore-unreachable'] === true,
        });
        progress.complete('Project health report complete');
      } else if (args.hooks) {
        progress.step(0, 'Building provider hook matrix');
        if (isHuman) {
          const response = await dispatchRaw('query', 'admin', 'hooks.matrix', {
            detectProvider: true,
          });
          progress.complete('Hook matrix complete');
          if (response.success && response.data) {
            renderHookMatrixHuman(response.data as HookMatrixResult);
          } else {
            cliError(response.error?.message ?? 'Failed to build hook matrix', 1, {
              name: 'E_INTERNAL',
            });
            process.exitCode = 1;
          }
        } else {
          await dispatchFromCli(
            'query',
            'admin',
            'hooks.matrix',
            { detectProvider: true },
            { command: 'doctor', operation: 'admin.hooks.matrix' },
          );
          progress.complete('Hook matrix complete');
        }
      } else if (args.full) {
        progress.step(0, 'Running operational smoke tests');
        await dispatchFromCli(
          'query',
          'admin',
          'smoke',
          {},
          { command: 'doctor', operation: 'admin.smoke' },
        );
        progress.complete('Smoke tests complete');
      } else if (args.coherence) {
        progress.step(0, 'Running coherence check');
        await dispatchFromCli(
          'query',
          'check',
          'coherence',
          {},
          { command: 'doctor', operation: 'check.coherence' },
        );
        progress.complete('Coherence check complete');
      } else if (args.fix) {
        progress.step(4, 'Applying fixes');
        // T15015: link a signed-in host's AgentMBX (stderr only; the envelope below is the report).
        await (await import('../lib/nexus-first-run-cli.js')).runAgentMbxDoctorFix();
        await dispatchFromCli(
          'mutate',
          'admin',
          'health',
          { mode: 'repair' },
          { command: 'doctor', operation: 'admin.health' },
        );
        progress.complete('Fixes applied');
      } else if (args.comprehensive) {
        progress.step(0, 'Checking CLEO directory');
        await dispatchFromCli(
          'query',
          'admin',
          'health',
          { mode: 'diagnose' },
          { command: 'doctor', operation: 'admin.health' },
        );
        progress.complete('Comprehensive diagnostics complete');
      } else if (args['scan-rogue-cleo-dirs']) {
        progress.step(0, 'Scanning for rogue .cleo/ directories');
        const projectRoot = getProjectRoot();
        const reports = scanRogueCleoDirs(projectRoot);
        progress.complete(
          `Found ${reports.length} rogue .cleo/ director${reports.length === 1 ? 'y' : 'ies'}`,
        );

        cliOutput(reports, { command: 'doctor', operation: 'doctor.scan-rogue-cleo-dirs' });
      } else if (args['quarantine-rogue-cleo-dirs']) {
        const isDryRun = args['dry-run'] === true;
        progress.step(0, `${isDryRun ? '[DRY RUN] ' : ''}Scanning for rogue .cleo/ directories`);
        const projectRoot = getProjectRoot();
        const reports = scanRogueCleoDirs(projectRoot);

        if (reports.length === 0) {
          progress.complete('No rogue .cleo/ directories found — nothing to quarantine');
          cliOutput(
            { quarantined: [] },
            { command: 'doctor', operation: 'doctor.quarantine-rogue-dirs' },
          );
          return;
        }

        const quarantined: Array<{ packageName: string; from: string; to: string }> = [];
        const errors: Array<{ packageName: string; path: string; error: string }> = [];

        for (const report of reports) {
          if (isDryRun) {
            // Compute the target path for display without moving
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const targetPath = `${projectRoot}/.cleo/quarantine/${report.packageName}-${timestamp}`;
            quarantined.push({
              packageName: report.packageName,
              from: report.path,
              to: targetPath,
            });
          } else {
            try {
              const { quarantinePath } = quarantineRogueCleoDir(report, projectRoot);
              quarantined.push({
                packageName: report.packageName,
                from: report.path,
                to: quarantinePath,
              });
            } catch (err) {
              errors.push({
                packageName: report.packageName,
                path: report.path,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }

        const verb = isDryRun ? 'Would quarantine' : 'Quarantined';
        progress.complete(
          `${verb} ${quarantined.length} director${quarantined.length === 1 ? 'y' : 'ies'}${errors.length > 0 ? `, ${errors.length} failed` : ''}`,
        );

        cliOutput(
          { dryRun: isDryRun, quarantined, errors },
          { command: 'doctor', operation: 'doctor.quarantine-rogue-dirs' },
        );
        if (errors.length > 0) {
          process.exitCode = 1;
        }
      } else if (args['scan-stray-nexus-dbs']) {
        progress.step(0, 'Scanning for stray nexus.db files');
        const { detectAndRemoveLegacyGlobalFiles, detectAndRemoveStrayProjectNexus } = await import(
          '@cleocode/core/store/cleanup-legacy.js'
        );
        const { getCleoHome } = await import('@cleocode/core/core-paths');
        const cleoHome = getCleoHome();
        const projectRoot = getProjectRoot();

        const legacyResult = detectAndRemoveLegacyGlobalFiles(cleoHome);
        const strayResult = detectAndRemoveStrayProjectNexus(projectRoot);

        const isDryRun = args['dry-run'] === true;
        const report = {
          cleoHome,
          projectRoot,
          legacy: {
            removed: legacyResult.removed.length,
            files: legacyResult.removed,
          },
          stray: {
            removed: strayResult.removed,
            path: strayResult.path,
          },
          dryRun: isDryRun,
        };

        progress.complete(
          `Found ${legacyResult.removed.length} legacy + ${strayResult.removed ? 1 : 0} stray nexus.db`,
        );

        cliOutput(report, { command: 'doctor', operation: 'doctor.scan-stray-nexus-dbs' });
      } else if (args['audit-worktrees']) {
        progress.step(0, 'Auditing orphaned agent worktrees');
        const { auditOrphanWorktrees } = await import('@cleocode/core/gc/index.js');
        const { loadActiveTaskIds } = await import('@cleocode/core/gc/cleanup.js');
        const { computeProjectHash } = await import('@cleocode/paths');
        // T15067: judge with the project's real preserve set, scoped to its hash
        // directory, so the fix previews the same set (gc fails closed on none).
        const projectRoot = getProjectRoot();
        const checkResult = auditOrphanWorktrees(
          undefined,
          await loadActiveTaskIds(projectRoot),
          computeProjectHash(projectRoot),
        );
        progress.complete(`Worktree audit complete — ${checkResult.status}`);

        cliOutput(checkResult, { command: 'doctor', operation: 'doctor.audit-worktrees' });
        if (
          checkResult.details?.['orphans'] &&
          (checkResult.details['orphans'] as unknown[]).length > 0 &&
          (process.exitCode === undefined || process.exitCode === 0)
        ) {
          process.exitCode = 2;
        }
      } else if (args['audit-worktree-orphans']) {
        // T9808: comprehensive read-only audit —
        //   1. orphan .cleo/ dirs inside ANY git worktree
        //   2. worktrees outside the canonical XDG location
        //   3. rogue .cleo/worktrees/ DIRECTORY (council D009)
        // Also runs the legacy .claude/worktrees/ orphan scan for full coverage.
        // T9962: budgeted scan with configurable timeout + per-level fan-out cap.
        progress.step(0, 'Comprehensive worktree anomaly audit (T9808 / council D009)');
        const { auditWorktreeOrphansComprehensive, scanWorktreeOrphansBudgeted } = await import(
          '@cleocode/core/doctor/worktree-orphans.js'
        );
        const projectRoot = getProjectRoot();

        // Parse optional budget overrides from CLI flags (T9962).
        const timeoutSecs =
          args['timeout'] !== undefined ? Number.parseInt(String(args['timeout']), 10) : 30;
        const timeoutMs =
          Number.isFinite(timeoutSecs) && timeoutSecs > 0 ? timeoutSecs * 1000 : 30_000;
        const maxEntriesPerLevel =
          args['max-entries-per-level'] !== undefined
            ? Number.parseInt(String(args['max-entries-per-level']), 10)
            : 500;

        // Run both scans in parallel.
        const [comprehensive, legacyScanResult] = await Promise.all([
          auditWorktreeOrphansComprehensive(projectRoot),
          scanWorktreeOrphansBudgeted(projectRoot, {
            timeoutMs,
            maxEntriesPerLevel: Number.isFinite(maxEntriesPerLevel) ? maxEntriesPerLevel : 500,
          }),
        ]);

        const legacyOrphans = legacyScanResult.orphans;
        const totalAnomalies = comprehensive.count;

        // Queue soft-warn through pushWarning so it lands in envelope.meta.warnings (T9763/T9772).
        if (legacyScanResult.softWarnMessage) {
          pushWarning({
            code: 'W_DOCTOR_SCAN_SOFT_WARN',
            message: legacyScanResult.softWarnMessage,
            severity: 'warn',
          });
        }

        // Queue partial-result warning if the scan was aborted.
        if (legacyScanResult.isPartial) {
          const reason =
            legacyScanResult.partialReason === 'timeout'
              ? `timed out after ${timeoutSecs}s (use --timeout <seconds> to adjust)`
              : `per-level entry cap of ${maxEntriesPerLevel} exceeded (use --max-entries-per-level <n> to adjust)`;
          pushWarning({
            code: 'W_DOCTOR_SCAN_PARTIAL',
            message: `legacy orphan scan is PARTIAL — ${reason}. Results may be incomplete.`,
            severity: 'warn',
            context: {
              partialReason: legacyScanResult.partialReason,
              timeoutSecs,
              maxEntriesPerLevel,
            },
          });
        }

        progress.complete(
          `Found ${totalAnomalies} anomal${totalAnomalies === 1 ? 'y' : 'ies'}` +
            (legacyOrphans.length > 0 ? ` (${legacyOrphans.length} legacy orphan(s))` : '') +
            (legacyScanResult.isPartial ? ' [PARTIAL]' : ''),
        );

        cliOutput(
          {
            projectRoot,
            comprehensive,
            legacyOrphans,
            legacyScanPartial: legacyScanResult.isPartial,
            legacyScanPartialReason: legacyScanResult.partialReason,
            count: totalAnomalies,
          },
          { command: 'doctor', operation: 'doctor.audit-worktree-orphans' },
        );
        if (totalAnomalies > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
          process.exitCode = 2;
        }
      } else if (args['prune-worktree-orphans']) {
        // T9790: archive + remove orphan .cleo/ directories. Always writes
        // a tarball + audit-log line BEFORE removing anything.
        // T9962: budgeted scan with configurable timeout + per-level fan-out cap.
        const isDryRun = args['dry-run'] === true;
        progress.step(
          0,
          `${isDryRun ? '[DRY RUN] ' : ''}Scanning + pruning worktree-orphan .cleo/ directories`,
        );
        const { pruneWorktreeOrphans, scanWorktreeOrphansBudgeted } = await import(
          '@cleocode/core/doctor/worktree-orphans.js'
        );
        const projectRoot = getProjectRoot();

        // Parse optional budget overrides from CLI flags (T9962).
        const timeoutSecs =
          args['timeout'] !== undefined ? Number.parseInt(String(args['timeout']), 10) : 30;
        const timeoutMs =
          Number.isFinite(timeoutSecs) && timeoutSecs > 0 ? timeoutSecs * 1000 : 30_000;
        const maxEntriesPerLevel =
          args['max-entries-per-level'] !== undefined
            ? Number.parseInt(String(args['max-entries-per-level']), 10)
            : 500;

        const scanResult = await scanWorktreeOrphansBudgeted(projectRoot, {
          timeoutMs,
          maxEntriesPerLevel: Number.isFinite(maxEntriesPerLevel) ? maxEntriesPerLevel : 500,
        });

        // Queue partial-result warning through pushWarning if the scan was aborted.
        if (scanResult.softWarnMessage) {
          pushWarning({
            code: 'W_DOCTOR_SCAN_SOFT_WARN',
            message: scanResult.softWarnMessage,
            severity: 'warn',
          });
        }
        if (scanResult.isPartial) {
          const reason =
            scanResult.partialReason === 'timeout'
              ? `timed out after ${timeoutSecs}s (use --timeout <seconds> to adjust)`
              : `per-level entry cap of ${maxEntriesPerLevel} exceeded (use --max-entries-per-level <n> to adjust)`;
          pushWarning({
            code: 'W_DOCTOR_SCAN_PARTIAL',
            message: `orphan scan is PARTIAL — ${reason}. Only orphans found before abort will be pruned.`,
            severity: 'warn',
            context: {
              partialReason: scanResult.partialReason,
              timeoutSecs,
              maxEntriesPerLevel,
            },
          });
        }

        const orphans = scanResult.orphans;

        if (orphans.length === 0) {
          progress.complete(
            `No worktree orphans found — nothing to prune${scanResult.isPartial ? ' [PARTIAL SCAN]' : ''}`,
          );
          cliOutput(
            {
              projectRoot,
              dryRun: isDryRun,
              archivePath: null,
              pruned: [],
              rejected: [],
              totalSizeBytes: 0,
              scanPartial: scanResult.isPartial,
              scanPartialReason: scanResult.partialReason,
            },
            { command: 'doctor', operation: 'doctor.prune-worktree-orphans' },
          );
          return;
        }

        const archiveDir = join(projectRoot, '.cleo', 'backups');
        const auditLogPath = join(projectRoot, '.cleo', 'audit', 'worktree-prune.jsonl');

        const result = await pruneWorktreeOrphans(orphans, {
          archiveDir,
          auditLogPath,
          dryRun: isDryRun,
          projectRoot,
        });

        const verb = isDryRun ? 'Would prune' : 'Pruned';
        progress.complete(
          `${verb} ${result.pruned.length} orphan${result.pruned.length === 1 ? '' : 's'}` +
            `${result.rejected.length > 0 ? `, ${result.rejected.length} rejected` : ''}` +
            `${scanResult.isPartial ? ' [PARTIAL SCAN]' : ''}`,
        );

        cliOutput(
          {
            projectRoot,
            ...result,
            scanPartial: scanResult.isPartial,
            scanPartialReason: scanResult.partialReason,
          },
          { command: 'doctor', operation: 'doctor.prune-worktree-orphans' },
        );
        if (result.rejected.length > 0) {
          process.exitCode = 1;
        }
      } else if (args['migrate-worktree-include']) {
        // T9983: legacy → canonical worktree-include migration.
        const isDryRun = args['dry-run'] === true;
        progress.step(
          0,
          `${isDryRun ? '[DRY RUN] ' : ''}Migrating .cleo/worktree-include → .worktreeinclude`,
        );
        const { migrateWorktreeIncludeFile } = await import(
          '@cleocode/core/scaffold/migrate-worktree-include'
        );
        const projectRoot = getProjectRoot();
        const result = await migrateWorktreeIncludeFile(projectRoot, { dryRun: isDryRun });
        progress.complete(`Migration ${result.action}`);

        cliOutput(result, { command: 'doctor', operation: 'doctor.migrate-worktree-include' });
      } else if (args['audit-temp']) {
        progress.step(0, 'Auditing orphaned CLEO temp directories');
        const { auditOrphanTempDirs } = await import('@cleocode/core/gc/index.js');
        const checkResult = await auditOrphanTempDirs();
        progress.complete(`Temp audit complete — ${checkResult.status}`);

        cliOutput(checkResult, { command: 'doctor', operation: 'doctor.audit-temp' });
        if (
          checkResult.details?.['orphans'] &&
          (checkResult.details['orphans'] as unknown[]).length > 0 &&
          (process.exitCode === undefined || process.exitCode === 0)
        ) {
          process.exitCode = 2;
        }
      } else if (args['audit-invariants'] || args['audit-sagas']) {
        // T10340 (R6): walk central INVARIANTS_REGISTRY (full or ADR-filtered).
        // --audit-sagas is a focused alias that delegates to the same walker
        // with adrFilter='ADR-073' (Saga T10326 invariant: one SSoT, two
        // surfaces). T10119: legacy CLI flag preserved verbatim.
        const isFocusedAlias = args['audit-sagas'] === true && args['audit-invariants'] !== true;
        const adrFilter = isFocusedAlias ? 'ADR-073' : undefined;
        const stepLabel = isFocusedAlias
          ? 'Auditing Saga hierarchy for ADR-073 invariants'
          : 'Walking central INVARIANTS_REGISTRY';
        progress.step(0, stepLabel);
        const { auditInvariantRegistry } = await import('@cleocode/core/doctor/invariant-audit.js');
        const projectRoot = getProjectRoot();
        const result = await auditInvariantRegistry(projectRoot, { adrFilter });

        const operation = isFocusedAlias ? 'doctor.audit-sagas' : 'doctor.audit-invariants';
        const summary =
          `Invariant audit complete — ${result.totalCount} entries walked, ` +
          `${result.errorCount} error / ${result.warningCount} warning / ${result.infoCount} info violation(s), ` +
          `${result.notApplicableCount} not-applicable, ${result.documentedCount} documented`;
        progress.complete(summary);

        if (isHuman && args.json !== true) {
          renderInvariantAuditHuman(result);
        }

        cliOutput(result, { command: 'doctor', operation });
        if (result.errorCount > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
          process.exitCode = 2;
        }
      } else {
        progress.step(0, 'Checking CLEO directory');
        await dispatchFromCli(
          'query',
          'admin',
          'health',
          { detailed: args.detailed, scratch: true },
          { command: 'doctor', operation: 'admin.health' },
        );

        if (process.exitCode === 3) return;

        // MIGRATE-AGENTS-V2-CONFLICT diagnostic: surface any unresolved
        // agent migration conflicts logged by `cleo migrate agents-v2`.
        // @task T1938 @epic T1929
        try {
          const projectRoot = getProjectRoot();
          const conflicts = readMigrationConflicts(projectRoot);
          if (conflicts.length > 0) {
            progress.complete(
              `Health check complete — ${conflicts.length} agent migration conflict(s) detected`,
            );
            humanLine(
              `\n[MIGRATE-AGENTS-V2-CONFLICT] ${conflicts.length} agent(s) have conflicting .cant content between disk and signaldock.db:`,
            );
            for (const c of conflicts) {
              humanLine(
                `  - ${c.agentName} (${c.filePath})\n` +
                  `    disk sha256:     ${c.newSha256 ?? 'unknown'}\n` +
                  `    registry sha256: ${c.existingSha256 ?? 'unknown'}\n` +
                  `    Resolve: inspect the conflict and either update the registry via\n` +
                  `    'cleo agent install --force <path>' or remove the conflicting file.`,
              );
            }
            humanLine(`  Audit log: .cleo/audit/migration-agents-v2.jsonl\n`);
            if (process.exitCode === undefined || process.exitCode === 0) {
              process.exitCode = 2;
            }
          } else {
            progress.complete('Health check complete');
          }
        } catch {
          progress.complete('Health check complete');
        }

        // Saga Hierarchy audit — runs on every default `cleo doctor` invocation
        // so ADR-073 §1.2 I5/I7/depth violations and auto-close drift surface
        // without requiring `--audit-sagas`. Any hard invariant violation
        // raises the exit code to 2; auto-close drift is a soft warning.
        // @task T10119 @saga T10113 @epic T10209
        try {
          const projectRoot = getProjectRoot();
          const { auditSagaHierarchy } = await import('@cleocode/core/doctor/saga-audit.js');
          const sagaAudit = await auditSagaHierarchy(projectRoot);

          if (sagaAudit.sagas.length === 0) {
            humanLine('\nSaga Hierarchy: no sagas found in tasks.db');
          } else {
            const header =
              `\nSaga Hierarchy (${sagaAudit.sagas.length} saga(s), ` +
              `${sagaAudit.count} violation(s), ${sagaAudit.driftCount} drift warning(s)):`;
            humanLine(header);
            for (const s of sagaAudit.sagas) {
              const violationSuffix =
                s.violations.length > 0 ? `, ${s.violations.length} violation(s)` : '';
              humanLine(
                `  ${s.sagaId} · status=${s.status} · ${s.doneCount}/${s.memberCount} members done${violationSuffix}`,
              );
              for (const v of s.violations) {
                humanLine(`    [${v.kind}] ${v.message}`);
              }
            }
          }

          if (sagaAudit.count > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
            process.exitCode = 2;
          }
        } catch (err) {
          // Audit must never crash the default doctor run; surface as a
          // soft warning instead.
          const msg = err instanceof Error ? err.message : String(err);
          humanLine(`\nSaga Hierarchy: audit skipped (${msg})`);
        }

        // T12886 — stored dependency cycles (read-only). New cycles are
        // refused by the cycle-guard triggers; this surfaces older ones with
        // the edges to remove. A cycle raises the exit code to 2.
        try {
          const { scanDependencyCycles } = await import(
            '@cleocode/core/doctor/dependency-cycles.js'
          );
          const cycles = await scanDependencyCycles(getProjectRoot());
          humanLine(
            `\nDependency cycles: ${cycles.cycleCount} (${cycles.edgeCount} edge(s) checked)`,
          );
          for (const c of cycles.components) humanLine(`  ${c.cycle.join(' → ')}`);
          if (cycles.repairPlan.length > 0) {
            humanLine('  Repair plan (review first; `cleo doctor dep-cycles` for JSON):');
            for (const r of cycles.repairPlan) humanLine(`    ${r.command}`);
          }
          if (cycles.cycleCount > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
            process.exitCode = 2;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          humanLine(`\nDependency cycles: check skipped (${msg})`);
        }
      }
    } catch (err) {
      progress.error('Health check failed');
      throw err;
    }
  },
});
