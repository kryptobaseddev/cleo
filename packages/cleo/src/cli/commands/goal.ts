/**
 * CLI `cleo goal` — the goal protocol verbs (epic T13791).
 *
 * CLEO owns the goal protocol; CLEO Goal is the goal runtime (owner
 * decision 2026-10-16). These verbs are the protocol's CLI surface; CLEO's
 * own goal loop and its `set`/`advance`/`subgoal`/`append` verbs were retired
 * in T13797; `status` now reads the runtime's live run.
 *
 *   - `cleo goal draft <taskId> [--tasks …] [--out <path>]` — write a goal/v1
 *     draft from task acceptance criteria (T13793).
 *   - `cleo goal start <slug>` — connect the harness, review and start a goal
 *     as the owner, an orchestrator or a lead; a worker may only request one (T15448).
 *   - `cleo goal close <slug> --outcome <file>` — record a run's per-AC
 *     evidence and complete fully proven tasks via `cleo done` (T13794).
 *   - `cleo goal install --harness <h>` — repair the harness registration that
 *     `cleo goal start` makes by itself (T13820, T15908).
 *   - `cleo goal list [--slug <id>]` — live goals in this project (T16416).
 *   - `cleo goal status [--task T123]` — the drafted goals and the live run
 *     from `cleo-goal status --json`, read-only (T13821).
 *   - `cleo goal store [<slug>]` — copy changed goals into the CLEO store (T16589).
 *   - `cleo goal wait record|show|due|outcome|resume|cancel` — durable external waits
 *     evaluated by OpenGoal without model-turn polling (T15869).
 *
 * Handlers are thin: the logic lives in `@cleocode/core/goal/*`.
 *
 * @epic T13791
 * @task T13797
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { GoalWaitResumeFailure } from '@cleocode/core/goal/wait-store.js';
import { getProjectRoot } from '@cleocode/core/paths.js';
import { callerCheckout } from '@cleocode/core/project-scope';
import { defineCommand, showUsage } from '../lib/define-cli-command.js';
import { emitGoalStatus } from '../lib/emit-goal-status.js';
import { cliError, cliOutput, humanWarn } from '../renderers/index.js';

/** Parse `--generation`, refusing anything but a non-negative integer. */
async function generationArg(value: unknown): Promise<number> {
  const generation = Number(value);
  if (!Number.isInteger(generation) || generation < 0) {
    const { GoalWaitStoreError } = await import('@cleocode/core/goal/wait-store.js');
    // @sync-invariant none:input-shape a malformed generation is refused before any store read
    throw new GoalWaitStoreError(
      'E_WAIT_INPUT_INVALID',
      '--generation must be a non-negative integer.',
    );
  }
  return generation;
}

function failGoalWait(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const coded =
    error instanceof Error
      ? (error as Error & { code?: unknown; codeName?: unknown; fix?: unknown })
      : null;
  const code =
    typeof coded?.codeName === 'string'
      ? coded.codeName
      : typeof coded?.code === 'string'
        ? coded.code
        : 'E_GOAL_WAIT';
  const fix =
    typeof coded?.fix === 'string' && coded.fix.trim()
      ? coded.fix
      : 'Run `cleo goal wait --help`, correct the input, and retry.';
  cliError(message, code, { fix });
  process.exitCode = 1;
}

/** Store the goal a command just changed. The command did its work, so a failure only warns. */
async function storeChangedGoals(projectRoot: string): Promise<void> {
  const { copyGoalsNow } = await import('@cleocode/core/goal/copy-stamp.js');
  const missing = await copyGoalsNow(projectRoot);
  if (missing) humanWarn(`The CLEO store does not hold every goal in full: ${missing}`);
}

/**
 * `cleo goal draft <taskId> [--tasks T2,T3] [--out <path>]` — write a goal/v1
 * draft from the tasks' acceptance criteria. Never starts a run; refuses to
 * overwrite an existing file.
 *
 * @task T13793
 */
const draftCommand = defineCommand({
  meta: {
    name: 'draft',
    description:
      "Write a goal/v1 draft (goal.yaml) from tasks' acceptance criteria. Never starts a run or overwrites a file.",
  },
  args: {
    taskId: { type: 'positional', description: 'Primary task id (names the goal)' },
    tasks: { type: 'string', description: 'More task ids the goal serves, comma-separated' },
    out: {
      type: 'string',
      description:
        'Output file <id>/goal.yaml inside the project. Defaults to .cleo/goals/<slug>/goal.yaml unless .cleo/goal-store.json configures a different store. Refused when the other store, such as the old .opencode/goals, holds a goal of that id.',
    },
  },
  async run({ args }) {
    const ids = [
      ...new Set(
        [String(args.taskId ?? ''), ...String(args.tasks ?? '').split(',')]
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    const { draftGoal } = await import('@cleocode/core/goal/draft.js');
    const result = await draftGoal(ids, {
      projectRoot: getProjectRoot(),
      ...(typeof args.out === 'string' && args.out ? { out: args.out } : {}),
    });
    if (!result.success) {
      cliError(result.error.message, result.error.code, { fix: result.error.fix });
      process.exitCode = result.error.exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'goal draft', operation: 'goal.draft' });
  },
});

const startCommand = defineCommand({
  meta: {
    name: 'start',
    description:
      'Validate, review and start a goal through CLEO Goal, connecting the harness Stop hook itself, as the owner, an orchestrator or a lead (a worker requests one).',
  },
  args: {
    slug: { type: 'positional', description: 'Goal slug to start' },
    session: {
      type: 'string',
      description:
        "Harness session id (defaults to this harness). To delegate, supply the target's active project-bound harness session id.",
    },
  },
  async run({ args }) {
    const { startGoal } = await import('@cleocode/core/goal/start.js');
    const result = await startGoal(String(args.slug ?? ''), getProjectRoot(), args.session);
    if (!result.success) {
      const { message, code, fix, details, exitCode } = result.error;
      cliError(message, code, { fix, details });
      // Human output has no details field, so show the runtime's own words.
      if (details && typeof details === 'object' && 'runtimeStderr' in details) {
        if (details.runtimeStderr) humanWarn(`open-goal stderr:\n${details.runtimeStderr}`);
      }
      process.exitCode = exitCode ?? 1;
      return;
    }
    await storeChangedGoals(getProjectRoot());
    cliOutput(result.data, { command: 'goal start', operation: 'goal.start' });
  },
});

/**
 * `cleo goal close <slug> --outcome <file>` — verify a goal run's outcome
 * against its contract, record per-AC evidence, then complete every task whose
 * criteria are all mapped through the `cleo done` path. Open criteria are
 * named per task; nothing is completed on their behalf.
 *
 * @task T13794
 */
const closeCommand = defineCommand({
  meta: {
    name: 'close',
    description:
      "Record a goal run's per-AC evidence from its outcome file, then complete each task whose criteria are all proven (via cleo done)",
  },
  args: {
    slug: { type: 'positional', description: 'Goal slug from cleo goal status' },
    outcome: {
      type: 'string',
      description: 'Path of the goal-outcome/v1 JSON file',
      required: true,
    },
  },
  async run({ args }) {
    const slug = String(args.slug ?? '').trim();
    if (!slug || typeof args.outcome !== 'string' || !args.outcome) {
      cliError('goal close needs <slug> and --outcome <file>', ExitCode.VALIDATION_ERROR, {
        name: 'E_VALIDATION',
      });
      return;
    }
    const projectRoot = getProjectRoot();
    const { closeGoal } = await import('@cleocode/core/goal/close.js');
    const closed = await closeGoal(slug, { projectRoot, outcomePath: args.outcome });
    if (!closed.success) {
      cliError(closed.error.message, closed.error.code, { fix: closed.error.fix });
      process.exitCode = closed.error.exitCode ?? 1;
      return;
    }
    await storeChangedGoals(projectRoot);
    const ready = closed.data.tasks.filter((t) => t.ready);
    const completions: Array<Record<string, unknown>> = [];
    if (ready.length > 0) {
      const { recordTasksDone } = await import('@cleocode/core/tasks/done-record.js');
      const { doneBatchEntry } = await import('./done.js');
      for (const task of ready) {
        // T13799: landed work no PR or branch cites completes from the run's head commit.
        const commit = task.completionCommit ? { commit: task.completionCommit } : {};
        for (const { taskId, result } of await recordTasksDone([task.taskId], {
          projectRoot,
          runTyped: true,
          ...commit,
        })) {
          completions.push(await doneBatchEntry(taskId, result, { taskId }));
        }
      }
    }
    cliOutput(
      {
        ...closed.data,
        tasks: closed.data.tasks.map((t) => {
          const completion = completions.find((c) => c.taskId === t.taskId) ?? null;
          return { ...t, ready: t.ready && completion?.completed === true, completion };
        }),
      },
      { command: 'goal close', operation: 'goal.close' },
    );
  },
});

/**
 * `cleo goal install --harness <h>` — register the CLEO Goal runtime
 * (`cleo-goal`) with one harness for this project.
 * `--dry-run` previews the opencode change without writing.
 *
 * @task T13820
 * @task T13869
 */
const installCommand = defineCommand({
  meta: {
    name: 'install',
    description:
      'Repair the harness connection cleo goal start makes by itself: register cleo-goal with OpenCode or install Stop for Claude Code, Antigravity, Codex (user-global) or Kimi (use the returned launch command for its separate project home).',
  },
  args: {
    harness: {
      type: 'string',
      description: 'Harness: opencode, claude, codex, hermes, kimi or antigravity',
      required: true,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Preview the change without writing (opencode only)',
    },
  },
  async run({ args }) {
    const { installGoalForHarness } = await import('@cleocode/core/goal/runtime.js');
    const result = await installGoalForHarness(
      getProjectRoot(),
      String(args.harness ?? ''),
      process.env,
      { dryRun: args['dry-run'] === true },
    );
    if (!result.success) {
      cliError(result.error.message, result.error.code, { fix: result.error.fix });
      process.exitCode = result.error.exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'goal install', operation: 'goal.install' });
  },
});

/**
 * `cleo goal status [--task T123]` — the drafted goals, the tasks they serve,
 * and the live run from `cleo-goal status --json` (T13821). Read-only.
 *
 * @task T13821
 */
const statusCommand = defineCommand({
  meta: {
    name: 'status',
    description:
      'Show the drafted goals, the CLEO tasks each serves, and the live CLEO Goal run (cleo-goal status --json); read-only, --task filters to one task. Goals in the old .opencode/goals are listed too: cleo-goal migrate previews their move to .cleo/goals, cleo-goal migrate --confirm copies those that no session runs',
  },
  args: {
    task: { type: 'string', description: 'Only goals serving this task (T123)' },
    open: {
      type: 'boolean',
      description:
        'List every open goal with its state, holder and criteria counts, also when its run is used up or its folder is gone',
    },
    text: {
      type: 'string',
      description: "Print the owner's full words of one open goal, as --open names it",
    },
  },
  async run({ args }) {
    if (typeof args.text === 'string' && args.text) {
      const { goalTexts } = await import('@cleocode/core/goal/current.js');
      const goals = await goalTexts(callerCheckout(), args.text);
      if (goals.length === 0) {
        cliError(`No open goal ${args.text}`, 'E_NOT_FOUND', { fix: 'cleo goal status --open' });
        process.exitCode = ExitCode.NOT_FOUND;
        return;
      }
      cliOutput({ goals }, { command: 'goal status', operation: 'goal.status' });
      return;
    }
    if (args.open === true) {
      const { goalsNotRead, listOpenGoals } = await import('@cleocode/core/goal/current.js');
      const root = callerCheckout();
      const goals = await listOpenGoals(root);
      const notRead = await goalsNotRead(root);
      cliOutput(
        { goals, ...(notRead.length > 0 && { notRead }) },
        { command: 'goal status', operation: 'goal.status' },
      );
      return;
    }
    // bin/cleo.js answers the plain form through goal-status-entry.ts, without this CLI (T15623).
    await emitGoalStatus(typeof args.task === 'string' ? args.task : undefined);
  },
});

const listCommand = defineCommand({
  meta: { name: 'list', description: 'List live goals for this project without a host session' },
  args: { slug: { type: 'string', description: 'Only this project goal' } },
  async run({ args }) {
    const { listProjectGoals } = await import('@cleocode/core/goal/read.js');
    const result = await listProjectGoals({
      projectRoot: getProjectRoot(),
      slug: typeof args.slug === 'string' ? args.slug : undefined,
    });
    if (!result.success) {
      cliError(result.error.message, result.error.code, { fix: result.error.fix });
      process.exitCode = result.error.exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'goal list', operation: 'goal.list' });
  },
});

/**
 * `cleo goal store [<slug>] [--run <id> --revision <n>]` — copy goals into the
 * CLEO store. The goal runtime calls it in the background after each write; the
 * arguments are a hint, and the state comes from the runtime's export.
 *
 * @task T16589
 */
const storeCommand = defineCommand({
  meta: {
    name: 'store',
    description:
      'Copy goals into the CLEO store, so a deleted goal folder loses nothing and backups carry it. Without a slug: every goal that changed.',
  },
  args: {
    slug: {
      type: 'positional',
      description: 'Only this goal (optional; default: every goal that changed)',
      required: false,
    },
    run: { type: 'string', description: 'Run that changed; with --revision, a hint' },
    revision: {
      type: 'string',
      description: 'Revision of that run; nothing is done when the store already holds it',
    },
  },
  async run({ args }) {
    // The goal runtime calls this in the checkout it works in.
    const projectRoot = callerCheckout();
    const slug = typeof args.slug === 'string' && args.slug ? args.slug : undefined;
    const revision = Number(args.revision);
    const { COPY_WAIT_MS, copyGoalsEverywhere, isGoalStored } = await import(
      '@cleocode/core/goal/copy.js'
    );
    const meta = { command: 'goal store', operation: 'goal.store' };
    if (
      slug &&
      typeof args.run === 'string' &&
      args.revision !== undefined &&
      Number.isSafeInteger(revision) &&
      (await isGoalStored(projectRoot, slug, args.run, revision))
    ) {
      cliOutput({ goals: [], alreadyStored: true }, meta);
      return;
    }
    const goals = await copyGoalsEverywhere(projectRoot, {
      ...(slug && { slug }),
      wait: COPY_WAIT_MS,
    });
    if (goals === null) {
      const { copyHolder } = await import('@cleocode/core/goal/copy-stamp.js');
      const busy = copyHolder(projectRoot);
      const by = busy?.holder
        ? `process ${busy.holder.pid} on ${busy.holder.host}, since ${new Date(busy.holder.since).toISOString()}`
        : 'another process';
      const seconds = busy?.freeInSeconds ?? 1;
      cliError(
        `Not stored yet: ${by}, still copies the goals of this project`,
        'E_GOAL_COPY_BUSY',
        {
          retryable: true,
          fix: `Run the same command again. If that process hangs, the way is free in ${seconds} seconds at the latest.`,
          details: { holder: busy?.holder ?? null, freeInSeconds: seconds },
        },
      );
      process.exitCode = 1;
      return;
    }
    const failed = goals.filter((goal) => goal.state === 'failed');
    if (failed.length > 0 || (slug && goals.length === 0)) {
      const message =
        failed.map((goal) => `${goal.slug}: ${goal.problem}`).join('; ') ||
        `This project has no goal ${slug}`;
      cliError(message, 'E_GOAL_NOT_STORED', {
        fix: 'Run cleo goal status, then cleo goal store again. The goal files are unchanged.',
        details: { goals },
      });
      process.exitCode = 1;
      return;
    }
    cliOutput({ goals }, meta);
  },
});

/**
 * `cleo goal resume [<slug>] [--folder <dir>] [--from <session>] [--harness <name>] [--full]` — continue an open goal
 * in this harness session. The runtime decides about the take-over; its refusal is passed on
 * with this command where it names its own.
 *
 * @task T16589
 */
const resumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description:
      'Continue an open goal in this harness session: take it over from the session that held it, and bring its files back from the CLEO store when the goal folder is gone.',
  },
  args: {
    slug: { type: 'positional', description: 'Goal (default: the only open one)', required: false },
    folder: { type: 'string', description: 'Its folder, when two checkouts have this goal' },
    from: {
      type: 'string',
      description:
        'Session it is taken from; needed when that session was seen in the last 30 minutes',
    },
    harness: {
      type: 'string',
      description:
        'Your harness (claude, codex, kimi, antigravity), when a shell of one was started from another',
    },
    session: { type: 'string', description: 'Your session in it, when no variable names it' },
    full: {
      type: 'boolean',
      description:
        'Print the whole hand-over, every criterion included. For the session that holds the goal; it takes over like cleo goal resume',
    },
  },
  async run({ args }) {
    const { resumeGoal } = await import('@cleocode/core/goal/resume.js');
    const result = await resumeGoal(callerCheckout(), {
      ...(typeof args.slug === 'string' && args.slug && { slug: args.slug }),
      ...(typeof args.folder === 'string' && args.folder && { folder: args.folder }),
      ...(typeof args.from === 'string' && args.from && { from: args.from }),
      ...(typeof args.harness === 'string' && args.harness && { harness: args.harness }),
      ...(typeof args.session === 'string' && args.session && { session: args.session }),
      ...(args.full === true && { full: true }),
    });
    if (!result.success) {
      const { message, code, fix, details, exitCode } = result.error;
      cliError(message, code, { fix, details });
      process.exitCode = exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'goal resume', operation: 'goal.resume' });
  },
});

/**
 * `cleo goal end <slug> [--folder <dir>] [--reason <text>]` — give an open goal up, one set in a
 * harness itself too. The store keeps who and when; the next `cleo resume` says it once.
 *
 * @task T16589
 */
const endCommand = defineCommand({
  meta: {
    name: 'end',
    description:
      'Give an open goal up and take it off resume: records who and when, and works for a goal set with /goal in Claude Code too. No goal file changes.',
  },
  args: {
    slug: { type: 'positional', description: 'Goal, as cleo goal status --open names it' },
    folder: { type: 'string', description: 'Its folder, when two checkouts have this goal' },
    reason: { type: 'string', description: 'Why it ends' },
  },
  async run({ args }) {
    const { endGoal } = await import('@cleocode/core/goal/end.js');
    const result = await endGoal(callerCheckout(), {
      slug: String(args.slug),
      ...(typeof args.folder === 'string' && args.folder && { folder: args.folder }),
      ...(typeof args.reason === 'string' && args.reason && { reason: args.reason }),
    });
    if (!result.success) {
      const { message, code, fix, details, exitCode } = result.error;
      cliError(message, code, { fix, details });
      process.exitCode = exitCode ?? 1;
      return;
    }
    cliOutput(result.data, { command: 'goal end', operation: 'goal.end' });
  },
});

const waitRecordCommand = defineCommand({
  meta: {
    name: 'record',
    description: 'Persist a versioned external-wait descriptor from JSON or @file.',
  },
  args: {
    descriptor: { type: 'string', description: 'Descriptor JSON or @file', required: true },
    wait: { type: 'string', description: "Wait identity; replaces the descriptor's waitId" },
    generation: {
      type: 'string',
      description: "Generation; replaces the descriptor's. Without either, the next one is taken",
    },
  },
  async run({ args }) {
    const { GoalWaitStoreError, nextGoalWaitGeneration, recordGoalWait } = await import(
      '@cleocode/core/goal/wait-store.js'
    );
    const input = String(args.descriptor ?? '');
    const named = typeof args.wait === 'string' ? { waitId: args.wait } : {};
    try {
      const projectRoot = getProjectRoot();
      const { readGoalWaitDescriptorInput } = await import('@cleocode/core/goal/wait-input.js');
      const wait = await recordGoalWait(
        {
          ...readGoalWaitDescriptorInput(input, projectRoot),
          ...named,
          ...(args.generation === undefined
            ? {}
            : { generation: await generationArg(args.generation) }),
        },
        projectRoot,
      );
      const nextGeneration = await nextGoalWaitGeneration(wait.holder, projectRoot);
      cliOutput(
        { wait, nextGeneration },
        { command: 'goal wait record', operation: 'goal.wait.record' },
      );
    } catch (error) {
      if (error instanceof GoalWaitStoreError && error.nextGeneration !== undefined) {
        const { joinCommandLine } = await import('@cleocode/core/tasks/command-line.js');
        const { nextGeneration } = error;
        const command = ['cleo', 'goal', 'wait', 'record', '--descriptor', input];
        if (named.waitId) command.push('--wait', named.waitId);
        command.push('--generation', String(nextGeneration));
        cliError(error.message, error.code, {
          fix: joinCommandLine(command),
          details: { nextGeneration },
        });
        process.exitCode = 1;
        return;
      }
      failGoalWait(error);
    }
  },
});

const waitShowCommand = defineCommand({
  meta: {
    name: 'show',
    description: 'Show a durable external wait and its terminal outcome, when present.',
  },
  args: {
    waitId: {
      type: 'positional',
      description: 'Wait to show (optional with --wait)',
      required: false,
    },
    wait: { type: 'string', description: 'Stable wait identity' },
  },
  async run({ args }) {
    try {
      const { GoalWaitStoreError, getGoalWaitSnapshot, nextGoalWaitGeneration } = await import(
        '@cleocode/core/goal/wait-store.js'
      );
      const projectRoot = getProjectRoot();
      const waitId = String(args.wait ?? args.waitId ?? '');
      if (!waitId)
        // @sync-invariant none:input-shape no wait was named; nothing is read
        throw new GoalWaitStoreError(
          'E_WAIT_INPUT_INVALID',
          'Name the wait to show.',
          'cleo goal wait show --wait <waitId>',
        );
      const snapshot = await getGoalWaitSnapshot(waitId, projectRoot);
      if (!snapshot)
        throw new GoalWaitStoreError('E_WAIT_NOT_FOUND', `Goal wait ${waitId} does not exist.`);
      const nextGeneration = await nextGoalWaitGeneration(snapshot.wait.holder, projectRoot);
      cliOutput(
        { ...snapshot, nextGeneration },
        { command: 'goal wait show', operation: 'goal.wait.show' },
      );
    } catch (error) {
      failGoalWait(error);
    }
  },
});

const waitDueCommand = defineCommand({
  meta: {
    name: 'due',
    description: 'List host-evaluated waits due for a goal, optionally restricted to one run.',
  },
  args: {
    goal: { type: 'string', description: 'Goal slug', required: true },
    run: { type: 'string', description: 'Exact goal run identity' },
    now: { type: 'string', description: 'Current UTC epoch milliseconds (defaults to now)' },
  },
  async run({ args }) {
    try {
      const { GoalWaitStoreError, listDueGoalWaits } = await import(
        '@cleocode/core/goal/wait-store.js'
      );
      const now = typeof args.now === 'string' ? Number(args.now) : Date.now();
      if (!Number.isFinite(now)) {
        throw new GoalWaitStoreError('E_WAIT_INPUT_INVALID', '--now must be epoch milliseconds.');
      }
      const waits = await listDueGoalWaits(
        {
          goalSlug: String(args.goal ?? ''),
          ...(typeof args.run === 'string' ? { runId: args.run } : {}),
        },
        now,
        getProjectRoot(),
      );
      cliOutput({ waits }, { command: 'goal wait due', operation: 'goal.wait.due' });
    } catch (error) {
      failGoalWait(error);
    }
  },
});

const waitOutcomeCommand = defineCommand({
  meta: {
    name: 'outcome',
    description: 'Record one idempotent terminal outcome from JSON or @file.',
  },
  args: {
    outcome: { type: 'string', description: 'Outcome JSON or @file', required: true },
  },
  async run({ args }) {
    try {
      const projectRoot = getProjectRoot();
      const { readGoalWaitOutcomeInput } = await import('@cleocode/core/goal/wait-input.js');
      const { recordGoalWaitOutcome } = await import('@cleocode/core/goal/wait-store.js');
      const outcome = await recordGoalWaitOutcome(
        readGoalWaitOutcomeInput(String(args.outcome ?? ''), projectRoot),
        projectRoot,
      );
      cliOutput({ outcome }, { command: 'goal wait outcome', operation: 'goal.wait.outcome' });
    } catch (error) {
      failGoalWait(error);
    }
  },
});

/** A stale generation may belong to a successor. Never instruct the caller to replay it. */
function waitRefused(action: 'resume' | 'cancel', id: string, result: GoalWaitResumeFailure): void {
  const {
    status,
    refusal: { code, currentGeneration },
  } = result;
  const inspect = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(id)
    ? `Run \`cleo goal wait show ${id}\`.`
    : 'Run `cleo goal wait show` with the original wait ID as one argument.';
  let advice = 'Check the holder, status and generation before taking any action.';
  if (status === 'resumed')
    advice = 'This wait already resumed. Reconcile the holder’s progress without replaying it.';
  if (status === 'cancelled') advice = 'This wait was cancelled. Do not resume it.';
  if (status === 'abandoned')
    advice = 'This wait was abandoned. Replaying it will not resume it. Check for a successor.';
  if (status === 'superseded')
    advice = 'Follow the successorWaitId in the outcome. Do not replay this wait.';
  if (status === 'waiting' && action === 'resume')
    advice = 'Wait for a terminal outcome before resuming.';
  cliError(`Goal wait ${action} refused: ${code}`, code, {
    details: { currentGeneration, waitStatus: status },
    fix: `${advice} ${inspect}`,
  });
  process.exitCode = 1;
}

const waitResumeCommand = defineCommand({
  meta: {
    name: 'resume',
    description: 'Atomically fence and resume one terminal goal wait.',
  },
  args: {
    wait: { type: 'string', description: 'Stable wait identity', required: true },
    generation: { type: 'string', description: 'Expected generation', required: true },
  },
  async run({ args }) {
    try {
      const { resumeGoalWait } = await import('@cleocode/core/goal/wait-store.js');
      const generation = await generationArg(args.generation);
      const result = await resumeGoalWait(
        { version: 1, waitId: String(args.wait ?? ''), generation },
        getProjectRoot(),
      );
      if (!result.ok) {
        return waitRefused('resume', String(args.wait ?? ''), result);
      }
      cliOutput(
        {
          holder: result.holder,
          outcome: result.outcome,
          generation: result.generation,
          nextGeneration: result.generation + 1,
        },
        { command: 'goal wait resume', operation: 'goal.wait.resume' },
      );
    } catch (error) {
      failGoalWait(error);
    }
  },
});

const waitCancelCommand = defineCommand({
  meta: {
    name: 'cancel',
    description:
      'Cancel a waiting condition or abandon a terminal wait without losing its outcome.',
  },
  args: {
    wait: { type: 'string', description: 'Stable wait identity', required: true },
    generation: { type: 'string', description: 'Expected generation', required: true },
    reason: {
      type: 'string',
      description: 'Owner-visible reason required to abandon a terminal wait without a successor',
    },
  },
  async run({ args }) {
    try {
      const { cancelGoalWait } = await import('@cleocode/core/goal/wait-store.js');
      const generation = await generationArg(args.generation);
      const result = await cancelGoalWait(
        {
          version: 1,
          waitId: String(args.wait ?? ''),
          generation,
          ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        },
        getProjectRoot(),
      );
      if (!result.ok) {
        return waitRefused('cancel', String(args.wait ?? ''), result);
      }
      cliOutput(
        {
          waitId: result.waitId,
          generation: result.generation,
          status: result.status,
          outcome: result.outcome,
          ...(result.abandonmentReason ? { abandonmentReason: result.abandonmentReason } : {}),
        },
        { command: 'goal wait cancel', operation: 'goal.wait.cancel' },
      );
    } catch (error) {
      failGoalWait(error);
    }
  },
});

const waitCommand = defineCommand({
  meta: {
    name: 'wait',
    description: 'Record, inspect, resolve and resume durable external goal waits.',
  },
  subCommands: {
    record: waitRecordCommand,
    show: waitShowCommand,
    due: waitDueCommand,
    outcome: waitOutcomeCommand,
    resume: waitResumeCommand,
    cancel: waitCancelCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((arg) => !arg.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});

/**
 * Parent `cleo goal` command — routes to the protocol verbs `draft`, `start`, `close`,
 * `end`, `install`, `list`, `resume`, `status`, `store` and `wait`; prints usage when invoked bare.
 *
 * @task T13797
 */
export const goalCommand = defineCommand({
  meta: {
    name: 'goal',
    description:
      'Draft a goal/v1 contract from task ACs, review and start it, close a run, resume or end a goal, install CLEO Goal, show status or manage durable external waits.',
  },
  subCommands: {
    draft: draftCommand,
    start: startCommand,
    close: closeCommand,
    end: endCommand,
    install: installCommand,
    list: listCommand,
    resume: resumeCommand,
    status: statusCommand,
    store: storeCommand,
    wait: waitCommand,
  },
  async run({ cmd, rawArgs }) {
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;
    await showUsage(cmd);
  },
});
