/**
 * Start the detached merge sweep (T14101), shared by the lazy start on read commands
 * and the refresh a recorded review verdict or request asks for (T14817).
 *
 * The sweep (`cleo done --from-merge all`) posts the `cleo/merge-close` status on every
 * open PR and closes the tasks merged PRs name. Without a refresh, a verdict recorded
 * after the last sweep leaves the status saying "no verdict" until some other command
 * happens to start a sweep, hours later (Axiom #3090, #3086), and a merged PR whose
 * last verdict arrives after the merge waits for the same chance.
 *
 * @task T14817
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewRefreshReceipt } from '@cleocode/contracts';

/** Why no sweep started, or null when one did. */
export type MergeSweepSpawnResult =
  | { started: true }
  | { started: false; reason: string; scheduled?: true };

/** Give CLI and remote agents the same recovery command without claiming a detached job succeeded. */
export function reviewRefreshReceipt(
  pr: number,
  result: MergeSweepSpawnResult,
): ReviewRefreshReceipt {
  return {
    status: result.started || result.scheduled ? 'pending' : 'skipped',
    ...(!result.started ? { reason: result.reason } : {}),
    fix: `cleo merge-close --pr ${pr}`,
  };
}

/** What the spawn reads and starts; tests inject fakes. */
export interface MergeSweepSpawnOptions {
  /** True: obey the 5-minute claim (the lazy start). False: start now (a recorded verdict). */
  readonly throttled: boolean;
  /** The CLI command running, for the worktree-build guard (release runs from worktrees are skipped). */
  readonly command: string;
  /** Refresh only this PR (a recorded verdict or request); unset sweeps every PR (the lazy start). */
  readonly prNumber?: number;
  /**
   * With `prNumber`: start at most one refresh of that PR per interval in this process.
   * A call inside the interval starts nothing now and schedules one trailing refresh at
   * the interval's end, so the last verdict is still reflected. For remote callers
   * (MCP, cleo-rpc), who must not start a detached child per call.
   */
  readonly minIntervalMs?: number;
  /** Override for tests. */
  readonly deps?: {
    readonly spawnChild?: (args: string[], cwd: string, env: NodeJS.ProcessEnv) => void;
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly execPath: string;
    readonly script: string;
  };
}

/** When this process last started a refresh of each `root#pr`, for `minIntervalMs`. */
const lastRefreshStart = new Map<string, number>();
/** The trailing refresh already scheduled for each `root#pr`. */
const trailingRefresh = new Set<string>();

/**
 * Start the detached merge sweep for a project, when it applies. Never throws.
 *
 * Applies only in a project that takes merged CI as evidence (`evidence.ciSatisfies`),
 * with `gh` credentials, outside CI, vitest and git hooks, and never from a CLI built in a
 * worktree. The sweep itself takes the store's sweep lock, so two starts never run two
 * sweeps. A one-PR refresh starts only when no other refresh of that PR waits (T16493).
 *
 * @param root - The project root.
 * @param opts - Throttled or immediate start, and the command name.
 * @returns Whether a sweep started, else why not.
 */
export async function startMergeSweep(
  root: string,
  opts: MergeSweepSpawnOptions,
): Promise<MergeSweepSpawnResult> {
  try {
    const env = opts.deps?.env ?? process.env;
    const {
      claimMergeRefresh,
      claimMergeSweep,
      holdMergeRefresh,
      lazySweepBlockedReason,
      mergeSweepChildEnv,
      mergeSweepSpawnAllowed,
      mergeSweepStoreRoot,
    } = await import('@cleocode/core/tasks/merge-close.js');
    // T15505: claim, coalesce and run the sweep in the store owner (the main checkout of a
    // worktree), so a worktree disposed before the child writes is never recreated.
    const storeRoot = mergeSweepStoreRoot(root);
    if (storeRoot === null) return { started: false, reason: 'no CLEO project at ' + root };
    const context = JSON.parse(
      readFileSync(join(storeRoot, '.cleo', 'project-context.json'), 'utf-8'),
    ) as { evidence?: { ciSatisfies?: unknown } };
    if (context.evidence?.ciSatisfies !== true)
      return { started: false, reason: 'not a ciSatisfies project' };
    if (!mergeSweepSpawnAllowed(env)) return { started: false, reason: 'sweeps are off here' };
    // T14168: never from a worktree-built CLI, never for release from a worktree.
    const cwd = opts.deps?.cwd ?? process.cwd();
    if ((await lazySweepBlockedReason(opts.command, cwd)) !== null)
      return { started: false, reason: 'blocked for a worktree build' };
    if (opts.throttled && !claimMergeSweep(storeRoot))
      return { started: false, reason: 'swept within the last 5 minutes' };
    if (opts.minIntervalMs !== undefined && opts.prNumber !== undefined) {
      const key = storeRoot + '#' + String(opts.prNumber);
      const now = Date.now();
      const last = lastRefreshStart.get(key);
      if (last !== undefined && now - last < opts.minIntervalMs) {
        if (!trailingRefresh.has(key)) {
          trailingRefresh.add(key);
          const timer = setTimeout(
            () => {
              trailingRefresh.delete(key);
              void startMergeSweep(storeRoot, { ...opts, minIntervalMs: undefined });
              lastRefreshStart.set(key, Date.now());
            },
            opts.minIntervalMs - (now - last),
          );
          timer.unref?.();
        }
        return {
          started: false,
          scheduled: true,
          reason: 'refresh coalesced within ' + opts.minIntervalMs + ' ms',
        };
      }
      lastRefreshStart.set(key, now);
    }
    // T16493: one refresh of a PR waits at a time, across processes; it covers later verdicts.
    const token =
      opts.prNumber === undefined ? undefined : claimMergeRefresh(storeRoot, opts.prNumber);
    if (token === null)
      return {
        started: false,
        scheduled: true,
        reason: 'a refresh of this PR already waits and covers this one',
      };
    const childEnv = {
      ...mergeSweepChildEnv(env),
      ...(token === undefined ? {} : { CLEO_MERGE_REFRESH_TOKEN: token }),
    };
    const args = [
      opts.deps?.script ?? process.argv[1] ?? '',
      'done',
      '--from-merge',
      opts.prNumber === undefined ? 'all' : String(opts.prNumber),
      '--quiet',
    ];
    if (opts.deps?.spawnChild) {
      opts.deps.spawnChild(args, storeRoot, childEnv);
    } else {
      const { spawn } = await import('node:child_process');
      const child = spawn(opts.deps?.execPath ?? process.execPath, args, {
        cwd: storeRoot,
        detached: true,
        stdio: 'ignore',
        // T14189: never the calling git hook's GIT_DIR / GIT_INDEX_FILE.
        env: childEnv,
      });
      // T14827: an async spawn failure (ENOENT, EAGAIN) is an 'error' event; with no listener
      // it would crash the review command that only wanted a best-effort refresh.
      const launched = await new Promise<boolean>((resolve) => {
        child.once('spawn', () => resolve(true));
        child.once('error', () => resolve(false));
      });
      child.unref();
      if (!launched) {
        if (token !== undefined && opts.prNumber !== undefined)
          holdMergeRefresh(storeRoot, opts.prNumber, token)();
        return { started: false, reason: 'could not start' };
      }
    }
    return { started: true };
  } catch {
    return { started: false, reason: 'could not start' };
  }
}

/**
 * Say that the one-PR `cleo/merge-close` refresh a recorded verdict asked for (T14817) did not
 * start (T14878): one line in the project's merge-close refresh log and one on stderr naming the
 * reason and `cleo merge-close --pr N`. The JSON stdout is untouched. Never throws.
 *
 * @param root - The project root.
 * @param prNumber - The PR the verdict was recorded on.
 * @param reason - Why {@link startMergeSweep} did not start the refresh.
 * @param writeErr - Where the line goes (default: stderr); tests inject it.
 */
export async function reportMergeCloseNotRefreshed(
  root: string,
  prNumber: number,
  reason: string,
  writeErr: (line: string) => void = (line) => void process.stderr.write(line),
): Promise<void> {
  try {
    const { logMergeCloseRefreshSkip } = await import('@cleocode/core/tasks/merge-close.js');
    logMergeCloseRefreshSkip(root, { pr: prNumber, command: 'cleo review', reason });
  } catch {
    // Best-effort: the stderr line below still names the fix.
  }
  writeErr(
    `cleo/merge-close not refreshed for PR #${prNumber}: ${reason}. Run: cleo merge-close --pr ${prNumber}\n`,
  );
}
