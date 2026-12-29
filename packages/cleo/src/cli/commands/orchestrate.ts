/**
 * CLI command group for multi-agent orchestration operations.
 *
 * Exposes all orchestration operations as a native citty subcommand group:
 *
 *   cleo orchestrate start <epicId>       — start orchestrator session
 *   cleo orchestrate status [epicId]      — epic/project status
 *   cleo orchestrate analyze <epicId>     — dependency structure analysis
 *   cleo orchestrate ready <epicId>       — parallel-safe ready tasks
 *   cleo orchestrate next <epicId>        — next task to spawn
 *   cleo orchestrate waves <epicId>       — dependency wave computation
 *   cleo orchestrate spawn <taskId>       — prepare subagent spawn context
 *   cleo orchestrate validate <taskId>    — validate subagent output
 *   cleo orchestrate context <epicId>     — orchestrator context summary
 *   cleo orchestrate ivtr                 — removed (T14311); prints a removal notice
 *   cleo orchestrate parallel <action> <epicId> — parallel wave execution
 *   cleo orchestrate unblock              — unblocking opportunities
 *   cleo orchestrate bootstrap            — brain state for agent bootstrap
 *   cleo orchestrate classify <request>   — CANT prompt-based routing
 *   cleo orchestrate fanout-status        — fanout manifest lookup
 *   cleo orchestrate handoff <taskId>     — session handoff + successor spawn
 *   cleo orchestrate spawn-execute <taskId> — adapter-registry spawn
 *   cleo orchestrate fanout <epicId>      — parallel fan-out spawn
 *   cleo orchestrate worker-exit          — worker completion signal (SessionEnd hook)
 *   cleo orchestrate worker <action> <recordId> — inspect/recover an exact Orca attempt
 *   cleo orchestrate worktree-complete <taskId> — canonical git merge --no-ff integration (ADR-062)
 *   cleo orchestrate lead <epicId> [--detached] — the no-hands lead (orchestrate.leadWorker.v1, T14363)
 *   cleo orchestrate lead-runner          — MCP stdio command runner for the no-hands lead (T14374)
 *
 * @task T4466, T478, T483, T811, T964
 * @epic T4454
 */

import { execFileSync } from 'node:child_process';
import type { EpicRollup, WaveRollup } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { BUILD_CONFIG } from '@cleocode/core/config/build-config';
import * as orchestration from '@cleocode/core/orchestration/index';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { defineCommand, showUsage } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { negatedFlag } from '../lib/negated-flag.js';
import { cliError, cliOutput } from '../renderers/index.js';

/**
 * Format an EpicRollup or WaveRollup as a human-readable terminal table.
 *
 * Columns: WAVE | TASK | TITLE | STATUS | GATES | LATEST. Blockers (if any)
 * are listed after the table.
 */
export function formatRollupTable(rollup: EpicRollup | WaveRollup): string {
  const waves: WaveRollup[] = 'waves' in rollup ? rollup.waves : [rollup];
  const lines: string[] = [];
  const header = ['WAVE', 'TASK', 'TITLE', 'STATUS', 'GATES', 'LATEST'];
  const rows: string[][] = [header];
  const blockers: { taskId: string; reason: string; detail?: string }[] = [];

  for (const wave of waves) {
    for (const w of wave.workers) {
      const gateSummary = Object.entries(w.gates ?? {})
        .map(([k, v]) => `${k}=${v === true ? 'ok' : v === false ? 'fail' : '-'}`)
        .join(',');
      const latest = w.latestManifestStatus
        ? `${w.latestManifestStatus}@${(w.latestManifestAt ?? '').slice(0, 19)}`
        : '-';
      rows.push([
        String(wave.waveId),
        w.taskId,
        (w.title ?? '').slice(0, 40),
        String(w.status ?? '-'),
        gateSummary || '-',
        latest,
      ]);
    }
    for (const b of wave.blockers) blockers.push(b);
  }

  // Compute column widths.
  const widths = header.map((_, ci) => Math.max(...rows.map((r) => (r[ci] ?? '').length)));
  for (const row of rows) {
    lines.push(row.map((c, i) => (c ?? '').padEnd(widths[i] ?? 0)).join('  '));
  }

  if (blockers.length > 0) {
    lines.push('');
    lines.push('Blockers:');
    for (const b of blockers) {
      lines.push(`  - ${b.taskId} [${b.reason}]${b.detail ? ` ${b.detail}` : ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * cleo orchestrate roll-up <epicId> — Lead-tier rollup of an epic or single wave.
 *
 * Delegates to `rollupEpicStatus`/`rollupWaveStatus` from @cleocode/core
 * (T9082, ADR-070). Supports `--wave <n>` filter and `--json` output.
 *
 * @task T9083
 */
const rollupCommand = defineCommand({
  meta: {
    name: 'roll-up',
    description: 'Lead-tier rollup of an epic (all waves or filtered by --wave)',
  },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to roll up',
      required: true,
    },
    wave: {
      type: 'string',
      description:
        'Filter to one wave, numbered from 1 as `cleo orchestrate waves` prints it (the n of topic epic-<id>.wave-<n>)',
    },
    json: {
      type: 'boolean',
      description: 'Emit machine-readable JSON instead of a human table',
    },
  },
  async run({ args }) {
    const epicId = String(args.epicId);
    const result: EpicRollup | WaveRollup =
      args.wave !== undefined && args.wave !== ''
        ? await orchestration.rollupWaveStatus(epicId, Number(args.wave))
        : await orchestration.rollupEpicStatus(epicId);

    cliOutput(result, { command: 'orchestrate', operation: 'orchestrate.waves' });
  },
});

/** cleo orchestrate start — start orchestrator session for an epic */
const startCommand = defineCommand({
  meta: { name: 'start', description: 'Start orchestrator session for an epic' },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to orchestrate',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'start',
      { epicId: args.epicId },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate status — get orchestration status for an epic or overall project */
const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Get orchestration status for an epic or overall project' },
  args: {
    epicId: {
      type: 'positional',
      description:
        'Epic ID to scope status to (omit for overall project); a task ID lists every worker of that task, finished ones included',
      required: false,
    },
    epic: {
      type: 'string',
      description: 'Epic ID to scope status to',
    },
    'merge-queue': {
      type: 'boolean',
      description: 'Show GitHub merge queue depth instead of epic status (T10445)',
    },
  },
  async run({ args }) {
    // T14533: a positional epic beside a different --epic is ambiguous; never pick one silently.
    if (args.epicId !== undefined && args.epic !== undefined && args.epicId !== args.epic) {
      cliError(
        `Two different epics given: positional ${args.epicId} and --epic ${args.epic}.`,
        'E_INVALID_INPUT',
        { fix: `Pass one epic: cleo orchestrate status ${args.epic}` },
      );
      process.exitCode = ExitCode.INVALID_INPUT;
      return;
    }
    if (args['merge-queue']) {
      const repo = BUILD_CONFIG.repository.fullName;
      let queueDepth = 0;
      let estimatedWaitMinutes = 0;
      let blocked = false;
      let note = 'merge queue not enabled';

      try {
        const raw = execFileSync(
          'gh',
          ['api', `repos/${repo}/merge-queue`, '--jq', '.entries | length'],
          { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 },
        );
        queueDepth = Number(raw.trim()) || 0;
        estimatedWaitMinutes = queueDepth * 5; // rough heuristic: ~5 min per PR
        blocked = queueDepth > 10;
        note = queueDepth > 0 ? 'active' : 'empty';
      } catch {
        // 404 or other error — merge queue not enabled, return graceful defaults
      }

      cliOutput({ queueDepth, estimatedWaitMinutes, blocked, note }, { command: 'orchestrate' });
      return;
    }

    await dispatchFromCli(
      'query',
      'orchestrate',
      'status',
      { epicId: args.epicId ?? args.epic },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate dashboard — compact multi-agent observability snapshot */
const dashboardCommand = defineCommand({
  meta: {
    name: 'dashboard',
    description: 'Show queue depth, admin-merge rate, force-bypass rate, and active worktree count',
  },
  args: {
    window: {
      type: 'string',
      description: 'Audit rate window in hours (default: 24)',
    },
  },
  async run({ args }) {
    const rateWindowHours =
      args.window !== undefined ? Number.parseFloat(String(args.window)) : undefined;
    const metrics = await orchestration.collectOrchestrateDashboard(getProjectRoot(), {
      ...(rateWindowHours !== undefined && Number.isFinite(rateWindowHours) && rateWindowHours > 0
        ? { rateWindowHours }
        : {}),
    });
    cliOutput(metrics, {
      command: 'orchestrate-dashboard',
      operation: 'orchestrate.dashboard',
    });
  },
});

/** cleo orchestrate analyze — analyze epic dependency structure */
const analyzeCommand = defineCommand({
  meta: { name: 'analyze', description: 'Analyze epic dependency structure' },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to analyze',
      required: true,
    },
    mode: {
      type: 'string',
      description: 'Analysis mode: critical-path or parallel-safety',
    },
    tasks: {
      type: 'string',
      description: 'Comma-separated task IDs for parallel-safety mode',
    },
  },
  async run({ args }) {
    const taskIds =
      typeof args.tasks === 'string' ? args.tasks.split(',').map((s) => s.trim()) : undefined;
    await dispatchFromCli(
      'query',
      'orchestrate',
      'analyze',
      { epicId: args.epicId, mode: args.mode, taskIds },
      { command: 'orchestrate' },
    );
  },
});

/**
 * cleo orchestrate ready — get parallel-safe ready tasks
 *
 * @task T1858
 */
const readyCommand = defineCommand({
  meta: {
    name: 'ready',
    description:
      "Get parallel-safe ready tasks. When the epic is a Saga (label='saga', ADR-073), traverses task_relations.type='groups' instead of parentId.",
  },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to query',
      required: true,
    },
    'ignore-deps-validate': {
      type: 'boolean',
      description:
        'Skip dep-graph validation and proceed even if issues exist (audit-logged bypass). CLI-only — sentient mode does not support this flag.',
    },
    via: {
      type: 'string',
      description:
        "Traversal mode (gh-390/ADR-073): 'parent' walks parentId only, 'saga' walks task_relations.type='groups' only, 'both' (default) auto-detects saga-labeled epics.",
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'ready',
      {
        epicId: args.epicId,
        ignoreDepsValidate: args['ignore-deps-validate'] === true,
        ...(args.via !== undefined && { via: args.via }),
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate report — grouped readiness report */
const reportCommand = defineCommand({
  meta: {
    name: 'report',
    description:
      'Grouped readiness report: ready, blocked, blockedBy, gate-blocked, invalid. Aligns with orchestrate.ready frontier. Supports pagination.',
  },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to generate the report for',
      required: true,
    },
    page: {
      type: 'string',
      description: 'Page number for paginated output (1-indexed, default 1)',
    },
    'page-size': {
      type: 'string',
      description: 'Page size for paginated output (default 50, max 200)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'report',
      {
        epicId: args.epicId,
        ...(args.page !== undefined && { page: Number(args.page) }),
        ...(args['page-size'] !== undefined && { pageSize: Number(args['page-size']) }),
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate next — get next task to spawn */
const nextCommand = defineCommand({
  meta: { name: 'next', description: 'Get next task to spawn' },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to query',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'next',
      { epicId: args.epicId },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate waves — compute dependency waves for an epic */
const wavesCommand = defineCommand({
  meta: {
    name: 'waves',
    description:
      "Compute dependency waves for an epic. Wave numbers are stable: a finished wave keeps its number and is listed as completed (--hide-completed omits it). When the epic is a Saga (label='saga', ADR-073), per-member wave plans are merged by index (wave N across all members → one unified wave N).",
  },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to compute waves for',
      required: true,
    },
    via: {
      type: 'string',
      description:
        "Traversal mode (gh-390/ADR-073): 'parent' walks parentId only, 'saga' walks task_relations.type='groups' only, 'both' (default) auto-detects saga-labeled epics.",
    },
    'hide-completed': {
      type: 'boolean',
      description:
        'Omit finished waves. Wave numbers are stable, so the remaining waves keep their numbers (the n of topic epic-<id>.wave-<n>)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'waves',
      {
        epicId: args.epicId,
        ...(args.via !== undefined && { via: args.via }),
        ...(args['hide-completed'] === true && { hideCompleted: true }),
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate plan — emit a deterministic wave+worker plan for an epic (T889 / W3-6) */
const planCommand = defineCommand({
  meta: {
    name: 'plan',
    description: 'Emit a deterministic wave+worker plan for an epic (machine-readable)',
  },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to plan',
      required: true,
    },
    tier: {
      type: 'string',
      description: 'Preferred resolver tier (0=project, 1=global, 2=packaged)',
    },
  },
  async run({ args }) {
    const preferTier =
      args.tier !== undefined ? (Number.parseInt(args.tier, 10) as 0 | 1 | 2) : undefined;
    await dispatchFromCli(
      'query',
      'orchestrate',
      'plan',
      { epicId: args.epicId, preferTier },
      { command: 'orchestrate', operation: 'orchestrate.plan' },
    );
  },
});

/** cleo orchestrate spawn — prepare spawn context for a subagent */
const spawnCommand = defineCommand({
  meta: { name: 'spawn', description: 'Prepare spawn context for a subagent' },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to prepare spawn context for',
      required: true,
    },
    protocol: {
      type: 'string',
      description: 'Protocol type override',
    },
    tier: {
      type: 'string',
      description:
        'Protocol tier: 0 (minimal), 1 (standard), 2 (full), or auto (default — inferred from role+size+labels via T892 heuristics)',
    },
    'no-worktree': {
      type: 'boolean',
      description:
        'Skip worktree provisioning for this spawn. The opt-out is logged to the audit log (T1140).',
    },
    'local-only': {
      type: 'boolean',
      description:
        'T14775: do not tell the worker to run cleo worktree publish; needs --reason and is audited to .cleo/audit/spawn-local-only.jsonl',
    },
    reason: {
      type: 'string',
      description: 'With --local-only: why this worker never publishes (10+ characters)',
    },
    'no-install': {
      type: 'boolean',
      description:
        'T13524: provision the worktree without running pnpm install. The envelope reports install.status=skipped ' +
        'with the command the worker runs instead.',
    },
    scope: {
      type: 'string',
      description:
        'T9807 sparse-checkout scope: directory prefix to check out in the worktree (cone mode). ' +
        'Example: --scope packages/cleo creates a worktree with only that subtree checked out. ' +
        'Reduces disk usage and checkout time for tasks scoped to a single package.',
    },
    'orchestrator-defer': {
      type: 'boolean',
      description:
        'T9214 atomicity waiver: defer worker file-scope declaration to commit time. ' +
        'Tier-1+ orchestrators only — records auditable atomicity_waiver in the spawn manifest. ' +
        'Bypasses E_ATOMICITY_NO_SCOPE for worker tasks without explicit AC.files.',
    },
    'lead-mbx': {
      type: 'string',
      description:
        'T13943: your AgentMBX mailbox name. The spawn prompt names it as the address the worker ' +
        'reports to; without it the prompt tells the worker to look in the task notes.',
    },
    base: {
      type: 'string',
      description:
        'T14027: create the task branch from this ref (branch, tag or sha) instead of HEAD. ' +
        'The ref must resolve to a commit; the primary checkout is never moved. An existing ' +
        'worktree or branch for the task with a different base is refused, never reset.',
    },
    'include-deps': {
      type: 'boolean',
      description:
        "T14045: start the task branch from a merge (--no-ff) of each dependency's task/<id> " +
        'branch onto the base (HEAD, or --base), built in a temporary worktree; the primary ' +
        'checkout never moves. A missing or conflicting dependency branch refuses the spawn.',
    },
    override: {
      type: 'boolean',
      description:
        'T14805: start the spawn even when the lane already runs its cap of sessions ' +
        '(orchestrate.maxPerLane, default 2) or the machine load is above ' +
        'orchestrate.loadQueueThreshold (default 36). Needs --override-reason; audited to ' +
        '.cleo/audit/spawn-override.jsonl.',
    },
    'override-reason': {
      type: 'string',
      description: 'T14805: why the lane cap and load queue are bypassed (10+ characters).',
    },
    resume: {
      type: 'boolean',
      description:
        'T10078 — skip worktree provisioning and attach to an existing locked worktree at the ' +
        'canonical XDG path. If the worktree does not exist, returns E_RESUME_WORKTREE_MISSING. ' +
        'Use after a prior aborted spawn left a worktree behind.',
    },
  },
  async run({ args }) {
    // T892: --tier accepts auto|0|1|2. 'auto' (and undefined) are forwarded
    // as undefined so the engine uses resolveEffectiveTier internally.
    // Explicit numeric values (0/1/2) bypass auto-selection.
    let tier: 0 | 1 | 2 | undefined;
    if (args.tier !== undefined && args.tier !== 'auto') {
      const parsed = Number.parseInt(args.tier, 10);
      if (parsed === 0 || parsed === 1 || parsed === 2) {
        tier = parsed;
      }
    }
    // T10430: --orchestrator-defer flows through as atomicityScope so the
    // engine can route the waiver into composeSpawnPayload → checkAtomicity.
    // Distinct from --scope (sparse-checkout): atomicityScope governs the
    // file-scope gate, spawnScope governs the worktree's checked-out tree.
    const atomicityScope: 'orchestrator-defer' | undefined = args['orchestrator-defer']
      ? 'orchestrator-defer'
      : undefined;
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'spawn',
      {
        taskId: args.taskId,
        protocolType: args.protocol,
        tier,
        // T12520 — citty parses `--no-worktree` as the NEGATION of `worktree`
        // (`{ worktree: false }`), never as `{ 'no-worktree': true }`, so reading
        // only `args['no-worktree']` made the opt-out a silent no-op: a worktree
        // was provisioned and the Worktree Setup block emitted anyway.
        noWorktree: args.worktree === false || args['no-worktree'] === true,
        ...(args.scope ? { spawnScope: args.scope } : {}),
        ...(atomicityScope ? { atomicityScope } : {}),
        resume: args.resume === true,
        ...(negatedFlag(args, 'install') ? { noInstall: true } : {}),
        ...(args['lead-mbx'] ? { leadMbx: args['lead-mbx'] } : {}),
        ...(args.base !== undefined ? { baseRef: args.base } : {}),
        ...(args['include-deps'] === true ? { includeDeps: true } : {}),
        ...(args.override === true
          ? {
              override: true,
              ...(typeof args['override-reason'] === 'string'
                ? { overrideReason: args['override-reason'] }
                : {}),
            }
          : {}),
        ...(args['local-only'] === true ? { localOnly: true } : {}),
        ...(typeof args.reason === 'string' && args.reason !== ''
          ? { localOnlyReason: args.reason }
          : {}),
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate validate — validate subagent output */
const validateCommand = defineCommand({
  meta: { name: 'validate', description: 'Validate subagent output' },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to validate output for',
      required: true,
    },
    file: {
      type: 'string',
      description: 'Output file path',
    },
    manifest: {
      type: 'boolean',
      description: 'Manifest entry was appended',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'validate',
      { taskId: args.taskId, file: args.file, manifestEntry: args.manifest },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate context — get orchestrator context summary */
const contextCommand = defineCommand({
  meta: { name: 'context', description: 'Get orchestrator context summary' },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to get context for',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'context',
      { epicId: args.epicId },
      { command: 'orchestrate' },
    );
  },
});

/**
 * cleo orchestrate ivtr — REMOVED (T14311). The IVTR loop, its `ivtr_state`
 * column and the `orchestrate.ivtr.*` operations are gone; the subcommand
 * stays only to print a removal notice. Its old flags are still declared so
 * the notice wins over an unknown-flag error.
 */
const ivtrCommand = defineCommand({
  meta: {
    name: 'ivtr',
    description: 'Removed (T14311): the IVTR loop is retired; prints a removal notice',
  },
  args: {
    taskId: { type: 'positional', description: 'Ignored', required: false },
    start: { type: 'boolean', description: 'Removed' },
    next: { type: 'boolean', description: 'Removed' },
    status: { type: 'boolean', description: 'Removed' },
    release: { type: 'boolean', description: 'Removed' },
    'loop-back': { type: 'boolean', description: 'Removed' },
    phase: { type: 'string', description: 'Removed' },
    reason: { type: 'string', description: 'Removed' },
    evidence: { type: 'string', description: 'Removed' },
  },
  async run() {
    cliError(
      "'cleo orchestrate ivtr' was removed in T14311: the IVTR loop is retired and nothing reads its state.",
      ExitCode.INVALID_INPUT,
      {
        name: 'E_COMMAND_REMOVED',
        fix: "Prove a task with evidence gates: 'cleo done <id> --plan', then 'cleo verify' and 'cleo complete'. Autonomous runs use CLEO Goal.",
      },
    );
    process.exit(ExitCode.INVALID_INPUT);
  },
});

/** cleo orchestrate parallel — manage parallel wave execution */
const parallelCommand = defineCommand({
  meta: { name: 'parallel', description: 'Manage parallel wave execution (action: start | end)' },
  args: {
    action: {
      type: 'positional',
      description: 'Action to perform: start or end',
      required: true,
    },
    epicId: {
      type: 'positional',
      description: 'Epic ID for wave execution',
      required: true,
    },
    wave: {
      type: 'string',
      description: 'Wave number',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'parallel',
      {
        action: args.action,
        epicId: args.epicId,
        wave: args.wave !== undefined ? Number.parseInt(args.wave, 10) : undefined,
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate unblock — analyze dependency graph for unblocking opportunities */
const unblockCommand = defineCommand({
  meta: { name: 'unblock', description: 'Analyze dependency graph for unblocking opportunities' },
  async run() {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'unblock.opportunities',
      {},
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate bootstrap — load brain state for agent bootstrapping */
const bootstrapCommand = defineCommand({
  meta: { name: 'bootstrap', description: 'Load brain state for agent bootstrapping' },
  args: {
    epic: {
      type: 'string',
      description: 'Epic ID to scope bootstrap context to',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'bootstrap',
      { epicId: args.epic },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate classify — classify a request using CANT prompt-based team routing */
const classifyCommand = defineCommand({
  meta: {
    name: 'classify',
    description: 'Classify a request using CANT prompt-based team routing',
  },
  args: {
    request: {
      type: 'positional',
      description: 'Request text to classify',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'classify',
      { request: args.request },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate fanout-status — get fanout status by manifest entry ID */
const fanoutStatusCommand = defineCommand({
  meta: { name: 'fanout-status', description: 'Get fanout status by manifest entry ID' },
  args: {
    'manifest-entry-id': {
      type: 'string',
      description: 'Manifest entry ID returned by orchestrate.fanout',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'query',
      'orchestrate',
      'fanout.status',
      { manifestEntryId: args['manifest-entry-id'] },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate handoff — perform session handoff and spawn successor */
const handoffCommand = defineCommand({
  meta: { name: 'handoff', description: 'Perform session handoff and spawn successor for a task' },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID to hand off',
      required: true,
    },
    protocol: {
      type: 'string',
      description: 'Protocol type for handoff',
      required: true,
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'handoff',
      { taskId: args.taskId, protocolType: args.protocol },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate spawn-execute — execute spawn for a task via the adapter registry */
const spawnExecuteCommand = defineCommand({
  meta: { name: 'spawn-execute', description: 'Execute spawn for a task via the adapter registry' },
  args: {
    'lead-mbx': {
      type: 'string',
      description: 'Route worker reports to this verified, held AgentMBX mailbox.',
    },
    role: {
      type: 'string',
      description:
        'T16374: start a persistent agent under this role name, with a mailbox it keeps, instead of a ' +
        'worker named after the task. Leads and orchestrators only; it changes no permission.',
    },
    adapter: {
      type: 'string',
      description: 'Explicit harness (default: verified Orca rotation, otherwise native selection)',
    },
    taskId: {
      type: 'positional',
      description: 'Task ID to execute spawn for',
      required: true,
    },
    base: {
      type: 'string',
      description:
        'T14046: create the task branch from this ref (branch, tag or sha) instead of HEAD, ' +
        'as `orchestrate spawn --base` does. A bad ref or a worktree on another base refuses ' +
        'the spawn; it never falls back to the project root.',
    },
    override: {
      type: 'boolean',
      description:
        'T14805: start the worker even when the lane already runs its cap of sessions ' +
        '(orchestrate.maxPerLane, default 2) or the machine load is above ' +
        'orchestrate.loadQueueThreshold (default 36). Needs --override-reason; audited to ' +
        '.cleo/audit/spawn-override.jsonl.',
    },
    'override-reason': {
      type: 'string',
      description: 'T14805: why the lane cap and load queue are bypassed (10+ characters).',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'spawn.execute',
      {
        taskId: args.taskId,
        ...(args.adapter !== undefined ? { adapterId: args.adapter } : {}),
        ...(args['lead-mbx'] !== undefined ? { leadMbx: args['lead-mbx'] } : {}),
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(args.base !== undefined ? { baseRef: args.base } : {}),
        ...(args.override === true
          ? {
              override: true,
              ...(typeof args['override-reason'] === 'string'
                ? { overrideReason: args['override-reason'] }
                : {}),
            }
          : {}),
      },
      { command: 'orchestrate' },
    );
  },
});

/**
 * cleo orchestrate worker-exit — a worker's own completion signal (T14359).
 *
 * Run by the worker as its session ends (its `SessionEnd` hook): closes the
 * worker record and fires SubagentStop once. Without `--status` the status is
 * derived from the task (a process exit is not task completion). Without
 * `--instance` it names the open record of the caller's session
 * (`CLEO_SESSION_ID`). Never fails the hook: an unknown or already-closed
 * worker reports `emitted: false`.
 *
 * With `--report` the running worker stores its final result on its own record
 * (T16367); the record closes later, when its session ends. A report that proves
 * nothing is refused.
 */
const workerExitCommand = defineCommand({
  meta: { name: 'worker-exit', description: "Record a worker's exit and fire SubagentStop once" },
  args: {
    instance: { type: 'string', description: 'Adapter instance id of the worker' },
    status: {
      type: 'string',
      description:
        'Completion status: complete | partial | blocked | failed (default: derived from the task)',
    },
    report: {
      type: 'string',
      description:
        "Store the calling worker's final report (the Return Format Contract block) on its own record, before it exits. Its first line names the status, so --status and --instance are refused with it",
    },
  },
  async run({ args }) {
    const { WORKER_EXIT_STATUSES, markWorkerExited } = await import(
      '@cleocode/core/orchestrate/worker-records'
    );
    if (typeof args.report === 'string') {
      if (args.status !== undefined || args.instance !== undefined) {
        cliError('--report takes neither --status nor --instance', 'E_INVALID_INPUT', {
          fix: 'Pass only --report: its first line names the status, and it is stored for the calling worker.',
        });
        process.exitCode = ExitCode.VALIDATION_ERROR;
        return;
      }
      const [{ checkedEnvSessionId }, { storeWorkerResult }] = await Promise.all([
        import('@cleocode/core/store/session-store'),
        import('@cleocode/core/orchestrate/worker-result'),
      ]);
      const root = getProjectRoot();
      const stored = await storeWorkerResult(await checkedEnvSessionId(root), args.report, root);
      if (!stored.success) {
        cliError(stored.error.message, stored.error.code, { fix: stored.error.fix });
        process.exitCode = stored.error.exitCode ?? ExitCode.VALIDATION_ERROR;
        return;
      }
      cliOutput(stored.data, { command: 'orchestrate worker-exit' });
      return;
    }
    const status = WORKER_EXIT_STATUSES.find((s) => s === args.status);
    if (args.status !== undefined && status === undefined) {
      const message = `--status must be one of ${WORKER_EXIT_STATUSES.join(', ')}`;
      cliOutput(
        { success: false, error: { code: 'E_INVALID_INPUT', message } },
        { command: 'orchestrate worker-exit' },
      );
      process.exitCode = 6;
      return;
    }
    const root = getProjectRoot();
    const { checkedEnvSessionId } = await import('@cleocode/core/store/session-store');
    const target = args.instance
      ? { instanceId: args.instance }
      : { sessionId: (await checkedEnvSessionId(root)) ?? undefined };
    const data = await markWorkerExited(target, status, root);
    cliOutput({ success: true, data }, { command: 'orchestrate worker-exit' });
  },
});

/** Thin supervision dispatch; core reloads and fences the exact saved Orca attempt. */
const workerCommand = defineCommand({
  meta: { name: 'worker', description: 'Inspect or recover an exact recorded Orca worker' },
  args: {
    action: {
      type: 'positional',
      description:
        'show | read | recover-start | recover-stop | retry | stop | ingest-report | relay-report',
      required: true,
    },
    recordId: {
      type: 'positional',
      description: 'Exact worker recordId from status',
      required: true,
    },
    cursor: { type: 'string', description: 'Source-pinned worker-read cursor (read only)' },
    'message-id': { type: 'string', description: 'Exact worker_done id (ingest-report only)' },
  },
  async run({ args }) {
    const { orcaWorkerRequestSchema } = await import('@cleocode/contracts/orca-execution.js');
    const parsed = orcaWorkerRequestSchema.safeParse({ ...args, messageId: args['message-id'] });
    if (!parsed.success) {
      cliError(parsed.error.message, 'E_INVALID_INPUT', {
        fix: 'Use cleo orchestrate worker --help.',
      });
      process.exitCode = ExitCode.VALIDATION_ERROR;
      return;
    }
    const [{ OrcaExecutionBackend }, { orchestrateOrcaWorker }] = await Promise.all([
      import('@cleocode/adapters/orca-execution'),
      import('@cleocode/core/orchestrate/orca-execution'),
    ]);
    const result = await orchestrateOrcaWorker(
      parsed.data,
      getProjectRoot(),
      new OrcaExecutionBackend(),
    );
    if (!result.success) {
      cliError(result.error.message, result.error.code, {
        fix: result.error.fix,
        details: result.error.details,
      });
      process.exitCode = result.error.exitCode ?? ExitCode.SPAWN_VALIDATION_FAILED;
      return;
    }
    cliOutput(result.data, { command: 'orchestrate worker' });
  },
});

/** cleo orchestrate fanout — fan out tasks for an epic using parallel spawn */
const fanoutCommand = defineCommand({
  meta: { name: 'fanout', description: 'Fan out tasks for an epic using parallel spawn' },
  args: {
    epicId: {
      type: 'positional',
      description: 'Epic ID to fan out',
      required: true,
    },
    tasks: {
      type: 'string',
      description: 'Comma-separated task IDs to fan out',
    },
  },
  async run({ args }) {
    const taskIds =
      typeof args.tasks === 'string' ? args.tasks.split(',').map((s) => s.trim()) : undefined;
    const items = taskIds ? taskIds.map((taskId) => ({ taskId, team: 'default' })) : undefined;
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'fanout',
      { epicId: args.epicId, items },
      { command: 'orchestrate' },
    );
  },
});

/**
 * cleo orchestrate prune — remove stale agent worktrees after task completion.
 *
 * Without a task ID, prunes all orphaned worktrees for the project.
 * With a task ID, prunes that specific worktree (unlocks, removes dir, deletes branch
 * if no commits are ahead of the current HEAD).
 *
 * Safe to call on already-clean repos — returns `status: 'skipped'` when there is
 * nothing to remove.
 *
 * @task T1462
 * @adr ADR-055
 */
const pruneCommand = defineCommand({
  meta: {
    name: 'prune',
    description:
      'Legacy project/task cleanup; for terminal tasks, TTL, size budget and machine-wide cleanup use cleo hygiene census --all-projects --dry-run',
  },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID whose worktree should be pruned (omit for bulk prune)',
      required: false,
    },
  },
  async run({ args }) {
    const taskId =
      typeof args.taskId === 'string' && args.taskId.length > 0 ? args.taskId : undefined;
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'worktree.prune',
      { taskId },
      { command: 'orchestrate' },
    );
  },
});

/**
 * cleo orchestrate worktree-complete — integrate a subagent worktree branch into the
 * project's default branch using canonical `git merge --no-ff` (ADR-062).
 *
 * Exposes the existing `worktree.complete` dispatch handler
 * ({@link handleWorktreeComplete} in `dispatch/domains/orchestrate.ts`) as a
 * first-class CLI subcommand so orchestrators can run a single deterministic
 * command instead of composing `git merge --no-ff task/<id>` manually.
 *
 * The handler delegates to {@link completeAgentWorktreeViaMerge} from
 * `@cleocode/core/internal`, which:
 *  - Rebases `task/<taskId>` onto the default branch (fast-forward, no conflict risk)
 *  - Merges with `--no-ff` to preserve all agent commit SHAs and authorship
 *  - Deletes the worktree filesystem entry and the `task/<taskId>` branch
 *
 * Returns the structured {@link WorktreeMergeResult} (mergeCommit, branchDeleted,
 * commitCount, etc.) as a LAFS envelope on stdout.
 *
 * ADR-062: `git merge --no-ff` is the ONLY canonical integration strategy for
 * agent worktrees. Cherry-pick is explicitly forbidden — it destroys commit SHAs
 * and breaks `git log --grep "<taskId>"` traceability.
 *
 * @task T1625
 * @adr ADR-062
 */
const worktreeCompleteCommand = defineCommand({
  meta: {
    name: 'worktree-complete',
    description:
      'Integrate subagent worktree into default branch via canonical git merge --no-ff (ADR-062). T9548: idempotent — re-running on a completed worktree is a no-op.',
  },
  args: {
    taskId: {
      type: 'positional',
      description: 'Task ID whose worktree branch should be merged (e.g. T1625)',
      required: true,
    },
    resolve: {
      type: 'string',
      description:
        'T9548 conflict-recovery mode: "auto" (default — attempt merge) or "manual" (skip merge, mark worktree as manually-handled in audit log)',
      default: 'auto',
    },
  },
  async run({ args }) {
    // T9548 — only forward `resolve` when explicitly set to 'manual'. The
    // dispatch handler normalises any other value to 'auto'.
    const resolveArg = typeof args.resolve === 'string' ? args.resolve : undefined;
    const params: Record<string, unknown> = { taskId: args.taskId };
    if (resolveArg === 'manual') {
      params.resolve = 'manual';
    }
    await dispatchFromCli('mutate', 'orchestrate', 'worktree.complete', params, {
      command: 'orchestrate',
    });
  },
});

/** cleo orchestrate approve — approve a pending HITL playbook gate (T935) */
const approveCommand = defineCommand({
  meta: {
    name: 'approve',
    description:
      'Owner only: approve a pending HITL playbook gate from an owner-marked terminal session',
  },
  args: {
    resumeToken: {
      type: 'positional',
      description: 'HMAC-signed resume token returned when the gate was created',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Optional justification note recorded on the audit row',
    },
    approver: {
      type: 'string',
      description: 'Identity of the approver (defaults to cli-user)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'approve',
      {
        resumeToken: args.resumeToken,
        reason: args.reason,
        approver: args.approver,
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate reject — reject a pending HITL playbook gate with a mandatory reason (T935) */
const rejectCommand = defineCommand({
  meta: {
    name: 'reject',
    description: 'Owner only: reject a pending HITL playbook gate with a mandatory reason',
  },
  args: {
    resumeToken: {
      type: 'positional',
      description: 'HMAC-signed resume token returned when the gate was created',
      required: true,
    },
    reason: {
      type: 'string',
      description: 'Justification for the rejection (mandatory, recorded on the audit row)',
      required: true,
    },
    approver: {
      type: 'string',
      description: 'Identity of the rejector (defaults to cli-user)',
    },
  },
  async run({ args }) {
    await dispatchFromCli(
      'mutate',
      'orchestrate',
      'reject',
      {
        resumeToken: args.resumeToken,
        reason: args.reason,
        approver: args.approver,
      },
      { command: 'orchestrate' },
    );
  },
});

/** cleo orchestrate pending — list all pending HITL playbook approvals (T935) */
const pendingCommand = defineCommand({
  meta: {
    name: 'pending',
    description:
      'List pending HITL playbook gates; tokens are visible only to the owner on their own terminal',
  },
  async run() {
    await dispatchFromCli('query', 'orchestrate', 'pending', {}, { command: 'orchestrate' });
  },
});

/**
 * cleo orchestrate lead <epicId> — spawn the no-hands lead for an epic (T14363).
 *
 * Runs only with `orchestrate.leadWorker.v1` on. Interactive by default (a
 * Claude session in this terminal that asks with AskUserQuestion);
 * `--detached` runs it in the background, asking the owner over AgentMBX.
 * Either way its tools are an allow list: the runner, mbx and, interactive
 * only, AskUserQuestion. All logic lives in `@cleocode/core/orchestrate/lead`.
 */
const leadCommand = defineCommand({
  meta: {
    name: 'lead',
    description:
      'Spawn the no-hands lead for an epic (orchestrate.leadWorker.v1): no Bash/Edit/Write, commands only through the lead runner',
  },
  args: {
    epicId: { type: 'positional', description: 'Epic the lead runs', required: true },
    adapter: { type: 'string', description: 'Spawn adapter id (default: first capable adapter)' },
    detached: {
      type: 'boolean',
      description:
        "Run the lead in the background; owner decisions go to the owner's AgentMBX mailbox as a hitl.request (default: interactive in this terminal, asking with AskUserQuestion)",
    },
  },
  async run({ args }) {
    const { orchestrateLead } = await import('@cleocode/core/orchestrate/lead');
    const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
    const result = await orchestrateLead(args.epicId, {
      projectRoot: getProjectRoot(),
      orca: new OrcaExecutionBackend(),
      mode: args.detached === true ? 'detached' : 'interactive',
      ...(args.adapter !== undefined ? { adapterId: args.adapter } : {}),
    });
    if (result.success) {
      cliOutput({ success: true, data: result.data }, { command: 'orchestrate lead' });
      return;
    }
    const { code, message, exitCode, fix, details } = result.error;
    cliError(message, code, { fix, details });
    process.exitCode = exitCode ?? 1;
  },
});

/**
 * cleo orchestrate lead-runner — serve the lead command runner over MCP stdio.
 *
 * A no-hands lead has no Bash; its agent definition starts this server and
 * runs allow-listed cleo and gh verbs through its one tool (T14374).
 */
const leadRunnerCommand = defineCommand({
  meta: {
    name: 'lead-runner',
    description:
      'Serve the lead command runner (MCP stdio): runs allow-listed cleo and gh argv, no shell',
  },
  async run() {
    const { serveLeadCommandRunner } = await import(
      '@cleocode/core/orchestration/lead-command-runner'
    );
    await serveLeadCommandRunner({ input: process.stdin, output: process.stdout });
  },
});

/**
 * Root orchestrate command group — all 25 multi-agent orchestration operations.
 *
 * Dispatches to the `orchestrate` and `pipeline` dispatch domains.
 *
 * @task T4466, T478, T483, T811, T1625
 * @epic T4454
 */
export const orchestrateCommand = defineCommand({
  meta: { name: 'orchestrate', description: 'Multi-agent orchestration commands' },
  subCommands: {
    start: startCommand,
    status: statusCommand,
    dashboard: dashboardCommand,
    'roll-up': rollupCommand,
    analyze: analyzeCommand,
    ready: readyCommand,
    report: reportCommand,
    next: nextCommand,
    waves: wavesCommand,
    plan: planCommand,
    spawn: spawnCommand,
    validate: validateCommand,
    context: contextCommand,
    ivtr: ivtrCommand,
    parallel: parallelCommand,
    unblock: unblockCommand,
    bootstrap: bootstrapCommand,
    classify: classifyCommand,
    'fanout-status': fanoutStatusCommand,
    handoff: handoffCommand,
    'spawn-execute': spawnExecuteCommand,
    fanout: fanoutCommand,
    'worker-exit': workerExitCommand,
    worker: workerCommand,
    prune: pruneCommand,
    'worktree-complete': worktreeCompleteCommand,
    // T935: HITL playbook approval gates
    approve: approveCommand,
    reject: rejectCommand,
    pending: pendingCommand,
    // T14363: no-hands lead entrypoint; T14374: its command runner
    lead: leadCommand,
    'lead-runner': leadRunnerCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
