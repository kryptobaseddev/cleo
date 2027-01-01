/**
 * Go on with a goal that was set in a harness itself (T16662).
 *
 * Such a goal has no contract and no run, so no other harness can drive it. It gets both
 * here: a contract with the owner's words and nothing else, and a run of CLEO Goal that
 * starts as held by the old session. The take-over that follows is that of every goal.
 *
 * @module @cleocode/core/goal/adopt
 * @task T16662
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalContract, GoalRunCopy } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { GOAL_CONTRACT_SCHEMA } from '@cleocode/contracts/goal-contract.js';
import { GOAL_TICK_PROVIDER_ENV } from '@cleocode/contracts/goal-runtime.js';
import { gracefulKillExec } from '@cleocode/paths';
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { safeParseJson } from '../store/parsers.js';
import { copyGoals, tasksOf } from './copy.js';
import {
  isMovable,
  isSessionActive,
  keeperOf,
  matchingOwnerWords,
  type OpenGoal,
  openGoals,
  reopenCommand,
  shorten,
} from './current.js';
import { renderGoalYaml } from './draft.js';
import { draftDirectories } from './draft-paths.js';
import { GOAL_QUIET_MS } from './driver.js';
import { callerName, closeGoal, reopenGoal } from './end.js';
import { fullWords } from './pasted.js';
import { goalRowId, minuteOf, readRun } from './run-file.js';
import { goalRuntimeMissing, resolveGoalBin } from './runtime.js';

/** What a goal was before CLEO Goal drove it. */
export interface AdoptedFrom {
  /** The goal, as the list named it. */
  readonly goal: string;
  /** The harness it was set in. */
  readonly harness: string;
  /** The session it was set in. */
  readonly sessionId: string;
  /** Its last state there. */
  readonly status: string;
  /** The last progress that harness recorded, or `null`. */
  readonly progress: string | null;
  /** When that was, UTC. */
  readonly lastActive: string;
  /** What it used there, when the harness counts it. */
  readonly usage?: GoalRunCopy['usage'];
  /** The other way: the command that opens the old conversation in its own harness. */
  readonly reopen?: string;
  /** What must not happen now. */
  readonly note: string;
}

/** States of a run that nobody can take over any more. */
const FINISHED = ['complete', 'failed', 'aborted', 'superseded'];

/** The slug of the goal that continues a harness goal: the same one at every try. */
const slugFor = ({ id, run }: OpenGoal): string => {
  const [, session = '', digest = ''] = id.split(':');
  return `${run.harness}-${session.slice(0, 8)}-${digest.slice(0, 6)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
};

/** The owner's words as a contract. Nothing the owner did not say becomes a rule. */
function contractFor(goal: OpenGoal, slug: string, from: AdoptedFrom, words: string): GoalContract {
  const text = goal.title ?? '';
  return {
    schema: GOAL_CONTRACT_SCHEMA,
    id: slug,
    title: shorten(text, 72),
    intent: { verbatim: words },
    // CLEO Goal compares outcomes to find the same work twice, so it is the owner's own.
    outcome: shorten(text, 400),
    scope: { in: [], out: [] },
    non_goals: ["Anything the owner's words do not ask for"],
    constraints: [
      `The owner set this goal with /goal in ${keeperOf(goal.run).name} and gave no criteria. C1 is no criterion of the owner: it only asks whether the owner's words are met. The non-goal is not from the owner either. Before the first step, propose criteria for the task to the owner or the lead. Until they accept some, the words alone decide.`,
    ],
    criteria: [
      {
        id: 'C1',
        statement: "The owner's words are met",
        essential: true,
        check: {
          kind: 'verifier',
          ask: `Are these words of the owner met in full? Name what shows it. The words: ${words}`,
        },
      },
    ],
    invariants: [],
    // The owner named none. CLEO writes in .cleo itself, and a goal cannot finish after a change
    // in a protected path; the runtime guards the goal's own folder without this.
    protect: [],
    assumptions: [],
    plan: [],
    budget: {},
    stop: { escalate_when: [] },
    autonomy: {
      questions: 'defer',
      on_user_message: 'steer',
      on_interrupt: 'pause',
      amend: [],
      on_stall: 'pause',
    },
    verification: { mode: 'host+verifier', max_rejections: 3, read: [] },
    execution: {},
    meta: {
      continues: {
        goal: from.goal,
        harness: from.harness,
        session: from.sessionId,
        status: from.status,
        progress: from.progress,
      },
    },
  };
}

/**
 * Start the run in the name of the old harness: it has the verifier that CLEO Goal asks for
 * at a start; that of the caller may have none. The session is a stand-in until the take-over.
 * CLEO Goal starts no second goal for one session, and the owner can set several in one.
 */
function startAs(
  root: string,
  slug: string,
  { goal, harness, reopen }: AdoptedFrom,
  session: string,
  by: string,
): EngineResult<{ readonly runId: string }> {
  const bin = resolveGoalBin();
  if (bin === null) return goalRuntimeMissing();
  const provider = harness === 'codex' ? 'codex' : 'claude-code';
  const flags = {
    session,
    actor: by,
    'on-behalf-of': 'owner',
    delegation: goal,
    source: 'cleo goal resume',
  };
  const r = spawnSync(
    // It runs commands of its own, which it ends on SIGTERM; SIGKILL follows (T16775).
    ...gracefulKillExec(
      bin,
      [
        'start',
        '--json',
        slug,
        ...Object.entries(flags).flatMap(([name, value]) => [`--${name}`, value]),
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
        // The caller is no parent of this run, and its harness is not the one that starts it.
        env: {
          ...process.env,
          [GOAL_TICK_PROVIDER_ENV]: provider,
          CLEO_SESSION_ID: undefined,
          ANTIGRAVITY_CONVERSATION_ID: undefined,
        },
      },
    ),
  );
  const answer = safeParseJson<{ ok: boolean; runId?: string; code?: string; reason?: string }>(
    r.stdout ?? '',
  );
  if (answer?.ok && answer.runId) return engineSuccess({ runId: answer.runId });
  const said =
    answer?.reason ?? (r.stderr || r.error?.message || 'no answer').trim().slice(0, 2000);
  // @sync-invariant none:local-only the runtime started nothing; the old goal stays open
  return engineError(
    answer?.code ?? 'E_GOAL_RUNTIME_FAILED',
    `${goal} was not continued: ${said}`,
    {
      exitCode: ExitCode.GENERAL_ERROR,
      fix: `The goal is unchanged. ${answer?.code === 'E_TRIAGE' ? `CLEO Goal takes it for the same work as the open goal it names. ${reopen ? `If both are wanted, go on with this one where it was set: ${reopen}. ` : ''}If the other one is given up, remove it with cleo-goal archive <its name> --abort, then` : `Its contract is ${slug}/goal.yaml in the goal store;`} try cleo goal resume ${goal} again.`,
    },
  );
}

/** Equal words are a reason to offer the existing work, never permission to merge or claim it. */
async function sameWords(root: string, goal: OpenGoal, managed: readonly OpenGoal[]) {
  for await (const { managed: other, contract } of matchingOwnerWords([goal, ...managed])) {
    const { slug, run, runId } = other;
    const folder = join(other.root, other.dir);
    const tasks = contract ? tasksOf(contract) : (other.tasks ?? []);
    const { plansByTask } = await import('../docs/lineage.js');
    const plans = tasks.length ? await plansByTask(root) : new Map<string, string>();
    const task = tasks.find((id) => plans.has(id)) ?? tasks[0];
    const plan = task && plans.get(task);
    const proven = run.criteria.filter((c) => c.status === 'pass').length;
    const total = run.criteria.length;
    const facts = [slug, task, plan, `${proven}/${total} proven`].filter(Boolean).join(' | ');
    // @sync-invariant none:local-only no contract, run or claim is written
    return engineError<never>(
      'E_GOAL_SAME_WORDS',
      `${goal.slug} has the same owner text as ${facts}. Both goals stay open. Nothing was started.`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Review both entries with cleo goal status --open. Continue the existing work with cleo goal resume ${slug}`,
        details: {
          native: goal.slug,
          managed: { goal: slug, runId, folder, task, plan, proven, total },
        },
      },
    );
  }
  return undefined;
}

/**
 * Give a goal of a harness a contract and a run, and close it as continued by that one. A
 * second try after a kill finds what the first one did and goes on there.
 *
 * @param root - Checkout the caller works in, which is that of the goal.
 * @param goal - The goal.
 * @param options - The session it is taken from, when the caller says it is lost, and the
 *   caller's own harness and session where the environment does not name them.
 * @param managed - Open CLEO runs in this project, including other checkouts.
 * @returns The new goal's slug, the stand-in that holds it when nobody else does, and what the old goal
 *   was; or why nothing was started.
 */
export async function adoptHarnessGoal(
  root: string,
  goal: OpenGoal,
  options: {
    readonly from?: string;
    readonly harness?: string;
    readonly session?: string;
  },
  managed: readonly OpenGoal[],
): Promise<
  EngineResult<{ readonly slug: string; readonly holder?: string; readonly from: AdoptedFrom }>
> {
  const { run, activeAt = run.updatedAt } = goal;
  const { name } = keeperOf(run);
  const harness = run.harness ?? '';
  const sessionId = run.harnessSessionId ?? '';
  const holder = { harness, sessionID: sessionId };
  const reopen = reopenCommand(goal, root);
  if (!isMovable(run))
    // @sync-invariant none:input-shape CLEO Goal cannot start in that harness; nothing is written
    return engineError(
      'E_GOAL_NOT_MOVABLE',
      `Nothing was taken over: a goal set in ${name} goes on only there for now`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        // A second process on a session that still works would drive the goal twice.
        fix: isSessionActive(goal)
          ? `Its session was active in the last ${GOAL_QUIET_MS / 60_000} minutes: go on there`
          : (reopen ?? `Open ${name} session ${sessionId} again`),
        details: { holder },
      },
    );
  // A harness started from the shell of another inherits its session id, so --harness decides.
  const mine = TERMINAL_KEY_SOURCES.filter(
    ({ kind, origin }) => kind === 'provider' && origin.startsWith(options.harness ?? ''),
  ).map(({ envVar }) => process.env[envVar]);
  if ([options.session, ...mine].includes(sessionId))
    // @sync-invariant none:input-shape the caller holds the goal already; nothing is written
    return engineError('E_GOAL_HELD_HERE', `${goal.slug} is set in this session, which drives it`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `Go on here. To move it, run cleo goal resume ${goal.slug} in the other session. If this is another harness that was started from the shell of ${name}, say so: cleo goal resume ${goal.slug} --harness <claude|codex|kimi|antigravity>`,
      details: { holder },
    });
  if (options.from !== undefined && options.from !== sessionId)
    // @sync-invariant none:input-shape the caller names another session; nothing is written
    return engineError(
      'E_TAKEOVER_HOLDER_CHANGED',
      `${goal.slug} is held by ${name} session ${sessionId}, not by ${options.from}`,
      { exitCode: ExitCode.VALIDATION_ERROR, fix: 'cleo goal status --open', details: { holder } },
    );
  if (options.from === undefined && isSessionActive(goal))
    // @sync-invariant none:local-only two sessions would drive one goal; nothing is written
    return engineError(
      'E_TAKEOVER_HOLDER_LIVE',
      `Nothing was taken over: ${name} session ${sessionId} was active at ${minuteOf(activeAt)}, in the last ${GOAL_QUIET_MS / 60_000} minutes, and may still work on ${goal.slug}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `First confirm that it is lost: its window or process is gone. Then: cleo goal resume ${goal.slug} --from ${sessionId}`,
        details: { holder },
      },
    );
  const from: AdoptedFrom = {
    goal: goal.slug,
    harness,
    sessionId,
    status: run.status,
    progress: run.next,
    lastActive: minuteOf(activeAt),
    ...(run.usage && { usage: run.usage }),
    ...(reopen && { reopen }),
    note: `CLEO cannot stop the goal in ${name}. If that session is opened again, run /goal clear there first, or two sessions drive the same goal.`,
  };
  const [store] = await draftDirectories(root);
  // The owner can set a goal again. Its run goes on, also after cleo goal end; one that is
  // finished stays, and the goal gets another.
  let slug = slugFor(goal);
  const canGoOn = async (): Promise<boolean> => {
    const there = readRun(join(store, slug));
    if (!there) return true;
    if (FINISHED.includes(there.status)) return false;
    // Read anew: another caller may have started it since this one chose the goal.
    const isOpen = (await openGoals(root)).some((at) => at.slug === slug && at.root === root);
    return isOpen || (await reopenGoal(root, goalRowId(slug, there.runId, join(store, slug))));
  };
  for (let n = 2; !(await canGoOn()); n++) slug = `${slugFor(goal)}-${n}`;
  const folder = join(store, slug);
  // resumeGoal knows it by its end.
  const standIn = `${sessionId}-${slug}`;
  const by = await callerName(root);
  if (!readRun(folder)) {
    const duplicate = await sameWords(root, goal, managed);
    if (duplicate) return duplicate;
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'goal.yaml');
    if (!existsSync(file)) {
      // Whole or not at all: half a contract would fail every later try.
      const pending = `${file}.${process.pid}.tmp`;
      const words = await fullWords(goal.root, goal.id, goal.title ?? '');
      writeFileSync(pending, renderGoalYaml(contractFor(goal, slug, from, words)));
      renameSync(pending, file);
    }
    const started = startAs(root, slug, from, standIn, by);
    // Another caller may have started it at the same moment.
    if (!started.success && !readRun(folder)) return started;
  }
  // The run exists: from here on it stands for the goal, also when the take-over is refused.
  if (goal.storedRevision === null) await copyGoals(goal.root, { wait: 8_000 });
  const closed = await closeGoal(root, goal.id, {
    by,
    at: Date.now(),
    reason: `continued by ${slug}`,
    revision: run.engineRevision,
    continuedBy: slug,
    shown: true,
  });
  const now = readRun(folder);
  const isFree = (now?.bound?.sessionID ?? now?.sessionID) === standIn;
  const left = closed ? '' : ` ${goal.slug} is still in the list: cleo goal end ${goal.slug}`;
  return engineSuccess({
    slug,
    ...(isFree && { holder: standIn }),
    from: { ...from, note: `${from.note}${left}` },
  });
}
