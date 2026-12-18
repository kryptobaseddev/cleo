/**
 * The silent AgentMBX link on normal CLI commands (T15015): a `cleo` call on a
 * host signed in to Cleo Nexus starts a detached child that runs
 * {@link ensureAgentMbxLinked} at most once per
 * {@link AGENTMBX_LINK_REFRESH_INTERVAL_MS}, the way the piggyback sync does
 * (T13553). The foreground command never waits for it and never fails
 * because of it; `cleo cloud status` and `cleo doctor` show what is still
 * unlinked, with its repair.
 *
 * The command's path costs one `stat` of a stamp under the CLEO home (the
 * CLI checks it before it even loads this module); the stamp is moved under
 * an exclusive lock before the spawn, so concurrent calls never both spawn
 * and a failing child retries a window later, not on every command. This
 * module imports nothing but Node and the CLEO home path. Never spawned for heavy or evidence runs
 * (`CLEO_RUN_CLASS`), under a test runner or CI (`VITEST`, `NODE_ENV=test`,
 * `CI`), or when `CLEO_AGENTMBX_DISABLE=1` or `CLEO_NEXUS_DEVICE=0`.
 *
 * @task T15015
 */

import { spawn } from 'node:child_process';
import {
  closeSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getCleoHome } from '../paths.js';

const WORKER_SPECIFIER = '@cleocode/core/cloud/agentmbx-link-refresh-entry.js';

/** How often a `cleo` call may start the background link (one hour). */
export const AGENTMBX_LINK_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

/** The throttle stamp under the CLEO home; its mtime is the last start. */
export const AGENTMBX_LINK_STAMP_FILE = 'agentmbx-link.stamp';

/** A claim lock older than this is a crashed claimer's, and is removed. */
const CLAIM_LOCK_STALE_MS = 60_000;

/** Whether a node error has this code. */
function hasCode(err: unknown, code: string): boolean {
  return err instanceof Error && 'code' in err && err.code === code;
}

/**
 * Claim this window: under an exclusive lock file (`<stamp>.lock`, created
 * with `wx`), check the stamp and move it to `now`. A concurrent call that
 * finds the lock held is throttled, so two calls never both spawn.
 */
function claimWindow(stamp: string, now: Date): boolean {
  mkdirSync(join(stamp, '..'), { recursive: true });
  const lock = `${stamp}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch (err) {
    if (!hasCode(err, 'EEXIST')) throw err;
    try {
      if (now.getTime() - statSync(lock).mtimeMs > CLAIM_LOCK_STALE_MS)
        rmSync(lock, { force: true });
    } catch {
      // Released meanwhile.
    }
    return false;
  }
  try {
    try {
      if (now.getTime() - statSync(stamp).mtimeMs < AGENTMBX_LINK_REFRESH_INTERVAL_MS) return false;
    } catch {
      // No stamp yet: due.
    }
    writeFileSync(stamp, now.toISOString());
    utimesSync(stamp, now, now);
    return true;
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

/** How {@link startAgentMbxLinkRefresh} ended. */
export type AgentMbxLinkRefreshOutcome = 'skipped' | 'throttled' | 'spawned' | 'failed';

/** Options for {@link startAgentMbxLinkRefresh}. */
export interface AgentMbxLinkRefreshOptions {
  /** Environment. @defaultValue process.env */
  env?: NodeJS.ProcessEnv;
  /** CLEO home holding the stamp. @defaultValue getCleoHome() */
  cleoHome?: string;
  /** Clock. */
  now?: () => Date;
  /** Starts the detached child; defaults to spawning the worker entry. */
  spawnWorker?: () => void;
}

/** True when this process must not start background work (tests, CI, governed runs, opt-outs). */
function suppressed(env: NodeJS.ProcessEnv): boolean {
  return (
    env['CLEO_RUN_CLASS'] !== undefined ||
    env['VITEST'] !== undefined ||
    env['NODE_ENV'] === 'test' ||
    (env['CI'] !== undefined && env['CI'] !== '' && env['CI'] !== 'false') ||
    env['CLEO_AGENTMBX_DISABLE'] === '1' ||
    env['CLEO_NEXUS_DEVICE'] === '0'
  );
}

function spawnDetachedWorker(): void {
  const entry = createRequire(import.meta.url).resolve(WORKER_SPECIFIER);
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  // A spawn failure is emitted asynchronously; never let it escape the command.
  child.on('error', () => {});
  child.unref();
}

/**
 * Start the background AgentMBX link if its window has elapsed. The caller
 * checks first that a device credential file exists, so a host never signed
 * in loads nothing. Never throws and never waits.
 *
 * @param opts - Test seams.
 * @returns What happened on the command's path.
 */
export function startAgentMbxLinkRefresh(
  opts: AgentMbxLinkRefreshOptions = {},
): AgentMbxLinkRefreshOutcome {
  const env = opts.env ?? process.env;
  try {
    if (suppressed(env)) return 'skipped';
    const now = (opts.now ?? (() => new Date()))();
    const stamp = join(opts.cleoHome ?? getCleoHome(), AGENTMBX_LINK_STAMP_FILE);
    if (!claimWindow(stamp, now)) return 'throttled';
    (opts.spawnWorker ?? spawnDetachedWorker)();
    return 'spawned';
  } catch (error) {
    if (env['CLEO_DEBUG'])
      process.stderr.write(
        `[cleo][debug] AgentMBX link refresh not started: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    return 'failed';
  }
}
