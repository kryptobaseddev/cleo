/**
 * Connect the harness before a goal starts (T15908), so `cleo goal start` needs no
 * separate `cleo goal install`. A harness whose turns cannot reach the goal is
 * refused before any run exists; a step only a person can take is named.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineResult, GoalStartWiring } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { codexCopyWarning, hasTrustRecord } from './driver.js';
import { GOAL_HARNESSES, type GoalHarness, installGoalForHarness } from './runtime.js';

/** Set by a launcher whose external driver re-prompts the agent (open-goal T401). */
const CONTINUATION_DRIVER_ENV = 'OCGOAL_CONTINUATION_DRIVER';

/** The `cleo goal install` harness name of a dispatcher provider, when it has one. */
export function goalHarnessOf(provider: string | undefined): GoalHarness | undefined {
  return provider === 'claude-code' ? 'claude' : GOAL_HARNESSES.find((h) => h === provider);
}

/** The Kimi config this process runs under, when it already dispatches Stop to CLEO. */
function kimiConfigWithStop(): string | null {
  const home = process.env['KIMI_CODE_HOME'] || join(homedir(), '.kimi-code');
  const config = join(home, 'config.toml');
  try {
    return /^\s*command\s*=.*cleo hook stop --provider kimi/m.test(readFileSync(config, 'utf8'))
      ? config
      : null;
  } catch {
    return null;
  }
}

/** What CLEO cannot do, or cannot see, for a harness it just wired. */
function remainingStep(
  harness: GoalHarness,
  changed: boolean,
  target: string,
  launch: string | undefined,
  delegated: boolean,
): string | undefined {
  if (harness === 'codex') {
    const copy = codexCopyWarning(target);
    // An entry this start did not change, with a trust record: nothing is left to trust (T16686).
    const recorded = !changed && hasTrustRecord(target);
    if (recorded && !delegated) return copy ?? undefined;
    return `Codex skips a new or changed hook until a person trusts it, and CLEO cannot see or grant that trust. Open /hooks in Codex and trust the "cleo hook stop" entry of ${target}; the goal cannot continue before that.${delegated ? ` CLEO wrote that file under this session's own CODEX_HOME. If the target session uses another CODEX_HOME it never reads it: run cleo goal install --harness codex in the target session.` : ''}${copy ? ` ${copy}` : ''}`;
  }
  if (harness === 'kimi')
    return `Kimi reads hooks only from its launch home. The goal continues only in a session launched with: ${launch}`;
  if (harness === 'antigravity')
    return 'Continuation in a live Antigravity session is not confirmed yet. If the goal does not continue after this turn, restart the session and check cleo goal status.';
  return changed
    ? 'Claude Code normally loads the new hook into a running session. If the goal does not continue after this turn, restart the session with claude --resume.'
    : undefined;
}

/**
 * Wire the Stop hook of the harness a goal is about to run in, through
 * {@link installGoalForHarness}. Idempotent; writes nothing `cleo goal install` does not.
 *
 * @param projectRoot - Project whose harness config is wired.
 * @param provider - Dispatcher provider of the target session, when known.
 * @param slug - Goal being started, for the fixes.
 * @param target - Harness session named by `--session`, when it is not the caller's own.
 * @returns What was wired, or a refusal: no run may be created after one.
 */
export async function wireGoalHarness(
  projectRoot: string,
  provider: string | undefined,
  slug: string,
  target?: string,
): Promise<EngineResult<GoalStartWiring>> {
  const harness = goalHarnessOf(provider);
  if (harness === undefined) {
    // An external driver, or a harness CLEO cannot identify, may still tick the goal.
    if (provider === undefined || process.env[CONTINUATION_DRIVER_ENV]?.trim())
      return engineSuccess({
        harness: null,
        status: 'not-wired',
        target: null,
        nextStep: provider
          ? `CLEO has no Stop hook for ${provider}. The goal continues only if the declared external driver runs cleo-goal tick at each turn end.`
          : `CLEO connected no Stop hook, because its records do not say which harness ${target ?? 'this session'} runs in. The goal cannot continue there without one: run cleo goal install --harness claude (or codex, antigravity) in that session.`,
      });
    // @sync-invariant none:local-only no run is created for a harness that cannot continue it
    return engineError(
      'E_CAPABILITY',
      `CLEO has no Stop hook for ${provider}, so the goal could not continue.`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Start it from Claude Code or Codex, or delegate it with cleo goal start ${slug} --session <target harness session id>.`,
      },
    );
  }
  const own = harness === 'kimi' && target === undefined ? kimiConfigWithStop() : null;
  if (own !== null) return engineSuccess({ harness, status: 'unchanged', target: own });

  const installed = await installGoalForHarness(projectRoot, harness);
  if (!installed.success) return installed;
  const { delivery, goal, launch } = installed.data;
  if (harness === 'opencode') {
    const loaded = goal?.action === 'already-present' ? '' : 'Restart OpenCode to load it, then ';
    // @sync-invariant none:local-only OpenCode continues only the runs its own plugin starts
    return engineError(
      'E_CAPABILITY',
      `OpenCode continues only goals its CLEO Goal plugin starts. The plugin is registered in ${goal?.file ?? '.opencode/opencode.json'}; no run was created.`,
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `${loaded}${loaded ? 'run' : 'Run'} /goal start ${slug} in OpenCode.`,
      },
    );
  }
  if (harness === 'kimi' && target === undefined) {
    const driver = process.env[CONTINUATION_DRIVER_ENV]?.trim()
      ? ''
      : ` Kimi's Stop hook continues a goal only once, so launch it in an Orca terminal with ${CONTINUATION_DRIVER_ENV}=orca (needs an open-goal release with external continuation drivers).`;
    // @sync-invariant none:local-only this Kimi session never reads the project's Stop hook
    return engineError(
      'E_CAPABILITY',
      'This Kimi session was not launched from the home that holds the Stop hook, so the goal could not continue.',
      {
        exitCode: ExitCode.GENERAL_ERROR,
        fix: `Relaunch Kimi with: ${launch} (it has its own login and history), then run cleo goal start ${slug} there.${driver}`,
      },
    );
  }
  const status =
    delivery?.status === 'installed' || delivery?.status === 'updated'
      ? delivery.status
      : 'unchanged';
  const file = delivery?.target ?? '';
  const nextStep = remainingStep(
    harness,
    status !== 'unchanged',
    file,
    launch,
    target !== undefined,
  );
  return engineSuccess({ harness, status, target: file, ...(nextStep ? { nextStep } : {}) });
}
