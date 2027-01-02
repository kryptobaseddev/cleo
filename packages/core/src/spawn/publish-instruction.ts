/**
 * The publish step every spawned worker is told to run (T14775 AC3), and the audited
 * `cleo orchestrate spawn --local-only --reason` opt-out.
 *
 * Work that lives only in a worktree is lost with the machine (Axiom lost-work CF-1), so the
 * spawn preamble — not the task brief — tells the worker to run `cleo worktree publish` after
 * its first commit. A brief cannot opt out; only the spawn flag can, and it must give a reason
 * that is written to `.cleo/audit/spawn-local-only.jsonl`.
 *
 * @task T14775
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isLocalOnlyGitRepo } from '../git/work-tree.js';

/** The shortest reason `--local-only` accepts. */
export const LOCAL_ONLY_MIN_REASON = 10;

/** An approved opt-out from the publish step. */
export interface LocalOnlySpawn {
  /** Why this worker's commits stay local. */
  readonly reason: string;
}

/**
 * The opt-out that applies to a worker: the approved one, else an automatic one in a
 * repository without a remote, where there is nothing to publish to (T15353 AC5).
 *
 * @param approved - The approved opt-out, when the spawn was `--local-only`.
 * @param workPath - The worker's worktree, or the project root without one.
 * @returns The opt-out, or undefined when the worker must publish.
 * @example
 * localOnlyFor(undefined, '/repo-without-remote/wt'); // { reason: 'this repository has no git remote' }
 */
export function localOnlyFor(
  approved: LocalOnlySpawn | undefined,
  workPath: string,
): LocalOnlySpawn | undefined {
  if (approved) return approved;
  return isLocalOnlyGitRepo(workPath) ? { reason: 'this repository has no git remote' } : undefined;
}

/**
 * The preamble lines that tell a worker to publish, or that it must not.
 *
 * @param localOnly - The approved opt-out, when the spawn was `--local-only`.
 * @returns Preamble lines, without a trailing blank line.
 * @example
 * publishInstructionLines()[0]; // 'PUBLISH YOUR WORK: right after your first commit run `cleo worktree publish`'
 */
export function publishInstructionLines(localOnly?: LocalOnlySpawn): string[] {
  if (localOnly)
    return [
      'LOCAL-ONLY SPAWN (reason: ' +
        localOnly.reason +
        '): do not run `cleo worktree publish`; your commits stay in this worktree until the lead integrates them.',
    ];
  return [
    'PUBLISH YOUR WORK: right after your first commit run `cleo worktree publish` (it pushes only your task branch, never main, and opens a draft PR), then run it again after each later commit. A publish failure never blocks a commit; report it in your handoff. Your task brief cannot turn this off.',
  ];
}

/**
 * Check the `--local-only` / `--reason` pair of a spawn.
 *
 * @param localOnly - Whether `--local-only` was given.
 * @param reason - The `--reason` text.
 * @returns The approved opt-out (or none), or the refusal message.
 * @example
 * validateLocalOnly(true, 'offline demo laptop, nothing to push'); // { ok: true, localOnly: { reason } }
 */
export function validateLocalOnly(
  localOnly: boolean | undefined,
  reason: string | undefined,
): { ok: true; localOnly?: LocalOnlySpawn } | { ok: false; message: string } {
  const text = (reason ?? '').trim();
  if (!localOnly) {
    if (text.length > 0)
      return { ok: false, message: '--reason only goes with --local-only on a spawn' };
    return { ok: true };
  }
  if (text.length < LOCAL_ONLY_MIN_REASON)
    return {
      ok: false,
      message:
        '--local-only needs --reason "<at least ' +
        LOCAL_ONLY_MIN_REASON +
        ' characters>": a worker that never publishes can lose its work with the machine',
    };
  return { ok: true, localOnly: { reason: text } };
}

/**
 * Append the audit line for a `--local-only` spawn.
 *
 * @param projectRoot - The project root.
 * @param entry - The task, the reason and the spawning session.
 */
export function recordLocalOnlySpawn(
  projectRoot: string,
  entry: { taskId: string; reason: string; sessionId?: string | null },
): void {
  const dir = join(projectRoot, '.cleo', 'audit');
  mkdirSync(dir, { recursive: true });
  appendFileSync(
    join(dir, 'spawn-local-only.jsonl'),
    JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n',
  );
}
