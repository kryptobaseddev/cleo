/**
 * Whether a harness is driving a goal, as far as CLEO can prove it (T16503).
 *
 * A Stop that arrived is the only proof of continuation. Without one, the
 * harness's own hook file still tells a missing hook from an untrusted one.
 * Read-only: nothing here writes a hook file or a goal.
 *
 * @task T16503
 */

import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GoalDriver, GoalHookState } from '@cleocode/contracts';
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
    return [JSON.stringify(key), `'${key}'`].some((quoted) =>
      config.includes(`[hooks.state.${quoted}]`),
    );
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
 * @returns The state, one plain line, and the next step when there is one.
 */
export function goalDriver(
  run: Pick<GoalRuntimeStatus, 'goal' | 'status' | 'bound' | 'harness'>,
  recorded: GoalTurns,
  hookFile: string | null,
  now: number = Date.now(),
): GoalDriver {
  const seen = run.bound ? run.bound.seen === true : recorded.lastTurnAt !== null;
  const turns = knownGoalTurns(recorded, seen);
  const { lastTurnAt, boundAt, waitUntil } = turns;
  const harness = run.bound?.harness ?? run.harness?.name ?? 'the harness';
  const moving = isGoalMoving(run.status);
  const stalled = goalStalledSince(run.status, turns, now) !== null;
  const found = hookFile === null ? 'unknown' : inspectStopHook(hookFile, harness);
  const delivered = seen && found !== 'not-configured' && !(stalled && found === 'untrusted');
  const hook: GoalHookState = delivered ? 'delivered' : found;
  const recent = seen && lastTurnAt !== null && now - lastTurnAt <= GOAL_QUIET_MS;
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
  else if (stalled) line = `Goal ${run.goal} is quiet: its host is gone or still in one long turn.`;
  else line = `No host is proven to drive goal ${run.goal} now.`;

  const copy = harness === 'codex' && hookFile !== null ? codexCopyWarning(hookFile) : null;
  let fix: string | undefined;
  if (hook === 'not-configured')
    fix = [
      `In the goal session, run: cleo goal install --harness ${harness}`,
      ...(harness === 'codex' ? [CODEX_TRUST_STEP] : []),
      ...(copy ? [copy] : []),
    ].join('. ');
  else if (hook === 'untrusted') fix = CODEX_TRUST_STEP;
  else if (stalled) fix = reopen(harness, turns.sessionId);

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
 * The hook file `cleo goal start` wired for a run, from the project's start journal.
 *
 * A run can be bound to another session later. The file of the session that
 * started it then says nothing about the one that drives it now.
 *
 * @param projectRoot - Project root.
 * @param runId - The run.
 * @param binding - The harness and session the run is bound to now.
 * @returns The file, or `null` when the start recorded none for this binding.
 */
export function recordedHookFile(
  projectRoot: string,
  runId: string | null,
  binding: { readonly harness: string | null; readonly sessionId: string | null },
): string | null {
  if (runId === null || binding.harness === null || binding.sessionId === null) return null;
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
    const same =
      entry.harness === binding.harness && entry.harnessSessionId === binding.sessionId;
    return same && typeof entry.hookFile === 'string' ? entry.hookFile : null;
  }
  return null;
}

/** One harness's CLEO Stop hook, as `cleo doctor hooks` lists it. */
export interface GoalStopHook {
  /** The harness. */
  readonly harness: 'claude' | 'codex';
  /** Its hook file for this project and environment. */
  readonly file: string;
  /** What the file, and a Stop that arrived, prove. */
  readonly state: GoalHookState;
  /** End of the last turn that arrived, epoch milliseconds. */
  readonly lastTurnAt: number | null;
}

/**
 * The goal Stop hook of Claude Code and Codex as this environment sees them.
 *
 * @param projectRoot - Project root.
 * @param driver - The live goal's driver and harness, when there is one.
 * @param env - Environment naming the Codex home.
 * @returns One row per harness.
 */
export function goalStopHooks(
  projectRoot: string,
  live: { readonly harness: string | null; readonly driver: GoalDriver } | null = null,
  env: Env = process.env,
): GoalStopHook[] {
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  const files = [
    ['claude', join(projectRoot, '.claude', 'settings.local.json')],
    ['codex', join(codexHome, 'hooks.json')],
  ] as const;
  return files.map(([harness, file]) => {
    const found = inspectStopHook(file, harness);
    const mine = live?.harness === harness ? live.driver : null;
    return {
      harness,
      file,
      state: found !== 'not-configured' && mine?.hook === 'delivered' ? 'delivered' : found,
      lastTurnAt: mine?.lastTurnAt ?? null,
    };
  });
}
