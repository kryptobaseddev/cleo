/**
 * Whether a harness is driving a goal, as far as CLEO can prove it (T16503).
 *
 * A Stop that arrived is the only proof of continuation. Without one, the
 * harness's own hook file still tells a missing hook from an untrusted one.
 * Read-only: nothing here writes a hook file or a goal.
 *
 * @task T16503
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GoalDriver, GoalHarnessHook, GoalHookState } from '@cleocode/contracts';
import type { GoalRuntimeStatus } from '@cleocode/contracts/goal-runtime.js';
import { safeParseJson } from '../store/parsers.js';

type Env = Readonly<Record<string, string | undefined>>;

/** A running goal with no finished turn for this long is shown as quiet. */
export const GOAL_QUIET_MS = 30 * 60_000;

/** The command every CLEO Stop hook runs, whatever wraps it. */
const STOP_COMMAND = 'cleo hook stop';

/** What the runtime recorded about the turns of one run. */
export interface GoalTurns {
  /** End of the last recorded turn, epoch milliseconds. */
  readonly lastTurnAt: number | null;
  /** When the run was bound to its harness session, epoch milliseconds. */
  readonly boundAt: number | null;
  /** That harness session. Only for a local answer: never send it over a host. */
  readonly sessionId: string | null;
  /** When a recorded wait ends, epoch milliseconds. */
  readonly waitUntil: number | null;
}

/** No recorded turn: an older runtime, or a run that cannot be read. */
export const NO_TURNS: GoalTurns = {
  lastTurnAt: null,
  boundAt: null,
  sessionId: null,
  waitUntil: null,
};

/**
 * The turns with an unknown time where a Stop is known to have arrived but the
 * read did not say when: the binding time would then pass for a quiet time.
 *
 * @param turns - The recorded turns.
 * @param seen - Whether the runtime has seen a Stop from the bound session.
 * @returns The turns, without a binding time in that case.
 */
export function knownGoalTurns(turns: GoalTurns, seen: boolean): GoalTurns {
  return seen && turns.lastTurnAt === null ? { ...turns, boundAt: null } : turns;
}

/** Since when no turn has ended; a later rebinding starts the count again. */
export function goalQuietSince(turns: GoalTurns): number | null {
  const { lastTurnAt, boundAt } = turns;
  return lastTurnAt === null || boundAt === null
    ? (lastTurnAt ?? boundAt)
    : Math.max(lastTurnAt, boundAt);
}

/** Whether a Stop has come since the run was bound to its session. */
function stopCame({ lastTurnAt, boundAt }: GoalTurns): boolean {
  return lastTurnAt !== null && lastTurnAt >= (boundAt ?? 0);
}

/** Whether nobody can say if a turn ended: the turns were not read, or a Stop came at an unknown time. */
function turnsUnknown({ lastTurnAt, boundAt }: GoalTurns): boolean {
  return lastTurnAt === null && boundAt === null;
}

/** Whether a run in this state is meant to take turns now. */
export function isGoalMoving(status: string): boolean {
  return status === 'running' || status === 'verifying';
}

/** The start of the quiet time, once a moving run has been quiet for too long. */
export function goalStalledSince(
  status: string,
  turns: GoalTurns,
  now: number = Date.now(),
): number | null {
  const since = goalQuietSince(turns);
  return isGoalMoving(status) && since !== null && now - since > GOAL_QUIET_MS ? since : null;
}

/** Whether Codex's config beside `file` holds a trust record for the hook at this position. */
function codexTrusts(file: string, group: number, handler: number): boolean | null {
  let config: string;
  try {
    config = readFileSync(join(dirname(file), 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  const paths = new Set([file, realpathSync(file)]);
  return [...paths].some((path) => {
    const key = `${path}:stop:${group}:${handler}`;
    return [JSON.stringify(key), `'${key}'`].some((quoted) => {
      // As the goal runtime reads it, so that both say the same (T16686).
      const [, after] = config.split(`[hooks.state.${quoted}]`);
      const record = after?.split(/^\s*\[/m)[0] ?? '';
      return /^\s*trusted_hash\s*=/m.test(record) && !/^\s*enabled\s*=\s*false/m.test(record);
    });
  });
}

/**
 * What a harness's hook file says about CLEO's Stop hook.
 *
 * @param file - The hook file.
 * @param harness - Harness that reads it; only Codex records trust where CLEO can look.
 * @returns `untrusted` only when Codex has no trust record for the entry. A record
 *   does not prove trust: Codex also compares a hash, which CLEO does not.
 */
export function inspectStopHook(
  file: string,
  harness: string,
): Exclude<GoalHookState, 'delivered'> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? 'not-configured'
      : 'unknown';
  }
  if (!text.includes(STOP_COMMAND)) return 'not-configured';
  if (harness === 'kimi')
    return /^\s*command\s*=.*cleo hook stop/m.test(text) ? 'installed' : 'not-configured';
  if (harness !== 'codex') return 'installed';
  const stop = safeParseJson<{
    hooks?: { Stop?: Array<{ hooks?: Array<{ command?: string }> }> };
  }>(text)?.hooks?.Stop;
  if (!Array.isArray(stop)) return 'unknown';
  for (const [group, entry] of stop.entries()) {
    const handler = entry?.hooks?.findIndex((hook) => hook.command?.includes(STOP_COMMAND)) ?? -1;
    if (handler >= 0)
      return codexTrusts(file, group, handler) === false ? 'untrusted' : 'installed';
  }
  return 'not-configured';
}

/**
 * Whether Codex can be seen to have a trust record for CLEO's entry: its config is there, and
 * {@link inspectStopHook} finds the record. Without a config nobody can tell.
 *
 * @param file - The hook file of Codex.
 * @returns `true` only with a record. It does not prove trust.
 */
export const hasTrustRecord = (file: string): boolean =>
  existsSync(join(dirname(file), 'config.toml')) && inspectStopHook(file, 'codex') === 'installed';

/**
 * Why a Codex hook file may lose CLEO's entry again, or `null` when it will not.
 *
 * A host that gives Codex a home of its own rebuilds that home's `hooks.json`
 * from `~/.codex/hooks.json` and drops what is not there (seen with Orca 1.4).
 *
 * @param file - The hook file CLEO wrote.
 * @param env - Environment naming the user's home.
 * @returns The warning with the lasting repair, or `null`.
 */
export function codexCopyWarning(file: string, env: Env = process.env): string | null {
  const source = join(env.HOME || homedir(), '.codex', 'hooks.json');
  if (file === source || inspectStopHook(source, 'claude') === 'installed') return null;
  return `${file} is not Codex's own ${source}. A host that manages this home, such as Orca, rebuilds it from ${source} and then drops the CLEO entry. To keep it, the owner runs: CODEX_HOME="$HOME/.codex" cleo goal install --harness codex`;
}

/** What a person does so that Codex runs the hook. */
export const CODEX_TRUST_STEP =
  'Codex skips a new or changed hook until a person trusts it: open /hooks in Codex and trust the "cleo hook stop" entry.';

/**
 * Why nothing proves yet that a goal goes on by itself, and what to do (T16686). Trust, the first
 * Stop and a goal that is held are three things: this speaks only of the first Stop, and of trust
 * as far as its record says. It names no file, so it can be shown to a caller over a host.
 *
 * @param run - The run as the runtime reports it.
 * @param hook - What its hook file says, from {@link goalDriver}.
 * @param recorded - Whether Codex is seen to have a trust record, from {@link hasTrustRecord}.
 * @returns The sentences, or `undefined` when a Stop has come or none is expected.
 */
export function unprovenContinuation(
  run: Pick<GoalRuntimeStatus, 'goal' | 'status' | 'bound' | 'stopHook'>,
  hook: GoalHookState,
  recorded: boolean,
): string | undefined {
  if (!isGoalMoving(run.status)) return undefined;
  const { goal, bound } = run;
  // Only a runtime that reports the hook would also report a binding.
  if (!bound)
    return run.stopHook
      ? `Goal ${goal} is not bound to a session yet: the end of the next turn in its session binds it. To take it over in this one, run: cleo goal resume ${goal}`
      : undefined;
  if (bound.stops !== 0 || bound.seen === true) return undefined;
  const { harness } = bound;
  const codex = harness === 'codex';
  const install = `In the goal session, run: cleo goal install --harness ${harness}`;
  const next = {
    'not-configured': `Its hook file has no CLEO Stop hook. ${install}`,
    untrusted: `Codex has no trust record for the hook. ${CODEX_TRUST_STEP}`,
    installed: codex
      ? 'The hook is there and, as seen from here, Codex has a trust record for it, so this is normal until the first turn ends. Only if a turn has ended since, look at "cleo hook stop" under /hooks in Codex: the record may be for an older entry, or the thread older than the hook.'
      : 'This is normal until the first turn ends.',
    unknown: codex
      ? `CLEO cannot see from here whether Codex trusts the hook. If a turn has ended since: ${CODEX_TRUST_STEP}`
      : 'This is normal until the first turn ends.',
    delivered: 'This is normal until the first turn ends.',
  }[codex && hook === 'installed' && !recorded ? 'unknown' : hook];
  return `Continuation of goal ${goal} is unproven: no Stop from ${harness} has arrived yet. ${next}`;
}

/** The harnesses whose turns reach a goal through a Stop hook file, by the name a person knows. */
const HARNESS_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi',
  antigravity: 'Antigravity',
} as const;

/** One of those harnesses, as `cleo goal install --harness` names it. */
export type StopHookHarness = keyof typeof HARNESS_NAMES;

const isStopHookHarness = (harness: string | null | undefined): harness is StopHookHarness =>
  harness != null && Object.hasOwn(HARNESS_NAMES, harness);

/** Where a harness that can keep its hook outside the project names its session to its commands. */
const OWN_SESSIONS = {
  claude: 'CLAUDE_CODE_SESSION_ID',
  codex: 'CODEX_THREAD_ID',
  kimi: 'KIMI_CODE_SESSION_ID',
} as const;

/**
 * The file in which a harness of this environment looks for CLEO's Stop hook: the one
 * `cleo goal install` writes. Claude Code also reads two others, which count when they have it.
 *
 * @param projectRoot - Project of the goal.
 * @param harness - The harness.
 * @param env - Environment naming its home.
 * @returns The file, whether it exists or not.
 */
export function stopHookFile(
  projectRoot: string,
  harness: StopHookHarness,
  env: Env = process.env,
): string {
  const home = env.HOME || homedir();
  if (harness === 'claude') {
    const local = join(projectRoot, '.claude', 'settings.local.json');
    const others = [join(projectRoot, '.claude'), env.CLAUDE_CONFIG_DIR || join(home, '.claude')];
    return (
      [local, ...others.map((dir) => join(dir, 'settings.json'))].find(
        (file) => inspectStopHook(file, harness) === 'installed',
      ) ?? local
    );
  }
  if (harness === 'codex') return join(env.CODEX_HOME || join(home, '.codex'), 'hooks.json');
  if (harness === 'kimi')
    return join(env.KIMI_CODE_HOME || join(home, '.kimi-code'), 'config.toml');
  return join(projectRoot, '.agents', 'hooks.json');
}

/** What a person does about a missing or untrusted hook; CLEO writes no harness file by itself. */
function hookFix(harness: string, hook: GoalHookState, file: string): string | undefined {
  if (hook === 'untrusted') return CODEX_TRUST_STEP;
  if (hook !== 'not-configured') return undefined;
  const copy = harness === 'codex' ? codexCopyWarning(file) : null;
  const after =
    harness === 'codex'
      ? CODEX_TRUST_STEP
      : harness === 'kimi'
        ? 'Then start Kimi with the command it prints, and resume the goal there'
        : harness === 'antigravity'
          ? 'Then restart the session'
          : undefined;
  return [`In the goal session, run: cleo goal install --harness ${harness}`, after, copy]
    .filter(Boolean)
    .join('. ');
}

/**
 * Whether the program that continues a goal is in place in a harness (T16655). Read-only.
 *
 * @param projectRoot - Project of the goal.
 * @param harness - The harness, as the runtime or `cleo goal install` names it.
 * @param env - Environment of a process of that harness: it names its home.
 * @returns What its hook file says, what happens to a goal there, and the step a person takes.
 */
export function goalHarnessHook(
  projectRoot: string,
  harness: string | null | undefined,
  env: Env = process.env,
): GoalHarnessHook {
  if (!isStopHookHarness(harness))
    return {
      driven: 'unknown',
      harness: harness ?? null,
      hook: 'unknown',
      line: `CLEO cannot tell whether a goal goes on by itself in ${harness ?? 'this harness'}. The first finished turn shows it; if the goal stops there, send a prompt.`,
      file: null,
    };
  const name = HARNESS_NAMES[harness];
  const file = stopHookFile(projectRoot, harness, env);
  const hook = inspectStopHook(file, harness);
  const stops = 'a goal stops after each turn here and waits until somebody sends a prompt';
  const line = {
    'not-configured': `NOT DRIVEN: ${name} has no CLEO Stop hook in ${file}, so ${stops}.`,
    untrusted: `NOT DRIVEN: ${name} does not trust the CLEO Stop hook in ${file} and skips it, so ${stops}.`,
    installed: `${name} has the CLEO Stop hook${harness === 'codex' ? ', and nothing says that it is not trusted' : ''}: a goal goes on after each turn.${harness === 'kimi' ? ' Kimi does that only once per prompt.' : ''} The first finished turn proves it.`,
    unknown: `CLEO cannot read ${file}, so it cannot tell whether a goal goes on by itself in ${name}.`,
  }[hook];
  const fix = hookFix(harness, hook, file);
  return {
    driven: hook === 'not-configured' || hook === 'untrusted' ? 'no' : 'unknown',
    harness,
    hook,
    line,
    ...(fix && { fix }),
    file,
  };
}

/** What to look at in a session that works while its hook brings nothing. It is not to be resumed. */
const hookNotRunning = (harness: string): string =>
  `If a turn has ended since, its Stop hook does not run. In that session: ${
    harness === 'codex'
      ? 'look at "cleo hook stop" under /hooks; the record of trust may be for an older entry, or the thread older than the hook'
      : 'check that the hook is loaded; the session may be older than the hook'
  }. Then cleo goal status shows whether a Stop arrives.`;

/** The command that opens the harness session a run is bound to. */
function reopen(harness: string, sessionId: string | null): string {
  if (sessionId !== null && /^[\w.-]+$/.test(sessionId)) {
    if (harness === 'codex') return `If its session is closed, run: codex resume ${sessionId}`;
    if (harness === 'claude') return `If its session is closed, run: claude --resume ${sessionId}`;
  }
  return 'Send the goal session a prompt; its next turn continues the goal.';
}

/**
 * Say whether a harness is driving an unfinished run now.
 *
 * @param run - The run as the runtime reports it.
 * @param recorded - Its recorded turns.
 * @param hookFile - The hook file the start recorded, or `null` when none was.
 * @param now - Epoch milliseconds.
 * @param activeAt - When its session last did anything in CLEO, when that is known.
 * @returns The state, one plain line, and the next step when there is one.
 */
export function goalDriver(
  run: Pick<GoalRuntimeStatus, 'goal' | 'status' | 'bound' | 'harness'>,
  recorded: GoalTurns,
  hookFile: string | null,
  now: number = Date.now(),
  activeAt: number | null = null,
): GoalDriver {
  const seen = run.bound ? run.bound.seen === true : recorded.lastTurnAt !== null;
  const turns = knownGoalTurns(recorded, seen);
  const { lastTurnAt, boundAt, waitUntil } = turns;
  const harness = run.bound?.harness ?? run.harness?.name ?? 'the harness';
  const moving = isGoalMoving(run.status);
  const stalled = goalStalledSince(run.status, turns, now) !== null;
  const inFile = hookFile === null ? 'unknown' : inspectStopHook(hookFile, harness);
  const unproven = harness === 'claude' && inFile === 'not-configured' && turnsUnknown(turns);
  const found = unproven ? 'unknown' : inFile;
  // At work, yet no turn end arrives: resuming it would start a second one (T16686).
  const atWork = stalled && activeAt !== null && now - activeAt <= GOAL_QUIET_MS;
  const recent = seen && lastTurnAt !== null && now - lastTurnAt <= GOAL_QUIET_MS;
  // Claude Code reads hooks from more places than CLEO does, so a Stop beats a missing file.
  const delivered =
    found === 'not-configured'
      ? harness === 'claude' && recent && stopCame(turns)
      : seen && !(stalled && found === 'untrusted');
  const hook: GoalHookState = delivered ? 'delivered' : found;
  const broken = hook === 'not-configured' || hook === 'untrusted';
  const driven = !moving ? 'held' : broken ? 'no' : recent ? 'yes' : 'unknown';

  const iso = (at: number): string => new Date(at).toISOString();
  const last =
    lastTurnAt !== null
      ? `Its last turn ended ${iso(lastTurnAt)}.`
      : seen
        ? `Stops from ${harness} have arrived; CLEO could not read when the last one did.`
        : boundAt !== null
          ? `No Stop from ${harness} has arrived since ${iso(boundAt)}.`
          : 'CLEO has no record of a turn.';
  const missing = `${hookFile} has no CLEO Stop hook`;
  let line: string;
  if (!moving) {
    const until = run.status === 'waiting' && waitUntil !== null ? ` until ${iso(waitUntil)}` : '';
    line = `Goal ${run.goal} is ${run.status}${until}, so no host is driving it.${hook === 'not-configured' ? ` ${missing}.` : ''}`;
  } else if (hook === 'not-configured') line = `No host can drive goal ${run.goal}: ${missing}.`;
  else if (driven === 'yes') line = `A host is driving goal ${run.goal}.`;
  else if (hook === 'untrusted')
    line = `Goal ${run.goal} cannot continue: Codex has no trust record for the CLEO Stop hook in ${hookFile}.`;
  else if (atWork)
    line = `The session of goal ${run.goal} is at work, last seen ${iso(activeAt)}, but no end of a turn reaches the goal: it is still in one long turn, or its Stop hook does not run.`;
  else if (stalled) line = `Goal ${run.goal} is quiet: its host is gone or still in one long turn.`;
  else line = `No host is proven to drive goal ${run.goal} now.`;

  const fix =
    (hookFile !== null && hookFix(harness, hook, hookFile)) ||
    (stalled && !broken
      ? atWork
        ? hookNotRunning(harness)
        : reopen(harness, turns.sessionId)
      : undefined);

  return {
    driven,
    lastTurnAt,
    quietSince: goalQuietSince(turns),
    hook,
    line: `${line} ${last}`,
    ...(fix ? { fix } : {}),
  };
}

/**
 * The hook file of the session a run is bound to: the one the project's start journal has for
 * it, from `cleo goal start` or `cleo goal resume`. The file of an earlier session says nothing
 * about the one that drives the run now. Without a line (T16655), Antigravity has its file in the
 * project, and only the session itself can name the one of Codex, Kimi or Claude Code. For another
 * reader a Claude Code hook in the project proves the hook, a missing one proves nothing: the
 * settings of the user, a plugin or a managed setting can have it.
 *
 * @param projectRoot - Project root.
 * @param runId - The run.
 * @param binding - The harness and session the run is bound to now.
 * @param env - Environment of the reader, which may be that session.
 * @returns The file, or `null` when neither tells it.
 */
export function boundHookFile(
  projectRoot: string,
  runId: string | null,
  binding: { readonly harness: string | null; readonly sessionId: string | null },
  env: Env = process.env,
): string | null {
  const { harness, sessionId } = binding;
  if (runId === null || harness === null || sessionId === null) return null;
  const recorded = recordedHookFile(projectRoot, runId, { harness, sessionId });
  if (recorded !== null || !isStopHookHarness(harness)) return recorded;
  if (harness === 'antigravity' || env[OWN_SESSIONS[harness]] === sessionId)
    return stopHookFile(projectRoot, harness, env);
  if (harness !== 'claude') return null;
  const project = ['settings.local.json', 'settings.json'].map((name) =>
    join(projectRoot, '.claude', name),
  );
  return project.find((file) => inspectStopHook(file, harness) === 'installed') ?? null;
}

/** The hook file the start journal has for a run and the session it is bound to. */
function recordedHookFile(
  projectRoot: string,
  runId: string,
  binding: { readonly harness: string; readonly sessionId: string },
): string | null {
  let text: string;
  try {
    text = readFileSync(join(projectRoot, '.cleo', 'audit', 'goal-start.jsonl'), 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes(runId)) continue;
    const entry = safeParseJson<{
      runId?: string;
      harness?: string;
      harnessSessionId?: string;
      hookFile?: string;
    }>(line);
    if (entry?.runId !== runId) continue;
    const same = entry.harness === binding.harness && entry.harnessSessionId === binding.sessionId;
    return same && typeof entry.hookFile === 'string' ? entry.hookFile : null;
  }
  return null;
}

/**
 * Why the run a harness holds goes on only by hand, or `undefined` when nothing says so (T16655).
 *
 * @param projectRoot - Checkout that holds the goal.
 * @param run - The run and the session it is bound to.
 * @param turns - Its recorded turns. A Stop that came since the binding, not long ago, outweighs a
 *   missing trust record, and for Claude Code a missing hook: it reads more places than CLEO does.
 *   There, turns that were not read ({@link NO_TURNS}) leave a missing hook unproven too.
 * @param env - Environment of the reader.
 */
export function missingGoalHook(
  projectRoot: string,
  run: {
    readonly runId: string;
    readonly status: string;
    readonly harness: string | null;
    readonly sessionId: string | null;
  },
  turns: GoalTurns,
  env: Env = process.env,
): string | undefined {
  const { harness } = run;
  const file = isGoalMoving(run.status) ? boundHookFile(projectRoot, run.runId, run, env) : null;
  if (file === null || !isStopHookHarness(harness)) return undefined;
  const hook = inspectStopHook(file, harness);
  const arrives = stopCame(turns) && goalStalledSince(run.status, turns) === null;
  if (hook === 'not-configured' && !(harness === 'claude' && (arrives || turnsUnknown(turns))))
    return `not driven: ${HARNESS_NAMES[harness]} has no CLEO Stop hook`;
  if (hook === 'untrusted' && !arrives)
    return `not driven: ${HARNESS_NAMES[harness]} does not trust the CLEO Stop hook`;
  return undefined;
}

/** One harness's CLEO Stop hook, as `cleo doctor hooks` lists it. */
export interface GoalStopHook {
  /** The harness. */
  readonly harness: StopHookHarness;
  /** Its hook file for this project and environment. */
  readonly file: string;
  /** What the file, and a Stop that arrived, prove. */
  readonly state: GoalHookState;
  /** End of the last turn that arrived, epoch milliseconds. */
  readonly lastTurnAt: number | null;
}

/**
 * The goal Stop hook of every harness that has one, as this environment sees them.
 *
 * @param projectRoot - Project root.
 * @param driver - The live goal's driver and harness, when there is one.
 * @param env - Environment naming the homes of Codex and Kimi.
 * @returns One row per harness.
 */
export function goalStopHooks(
  projectRoot: string,
  live: { readonly harness: string | null; readonly driver: GoalDriver } | null = null,
  env: Env = process.env,
): GoalStopHook[] {
  return Object.keys(HARNESS_NAMES)
    .filter(isStopHookHarness)
    .map((harness) => {
      const file = stopHookFile(projectRoot, harness, env);
      const found = inspectStopHook(file, harness);
      const mine = live?.harness === harness ? live.driver : null;
      return {
        harness,
        file,
        state:
          mine?.hook === 'delivered' && (found !== 'not-configured' || harness === 'claude')
            ? 'delivered'
            : found,
        lastTurnAt: mine?.lastTurnAt ?? null,
      };
    });
}
