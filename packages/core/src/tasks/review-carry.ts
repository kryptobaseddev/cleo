/**
 * Carrying a review verdict forward to a new PR head whose net diff did not change (T14908).
 *
 * A verdict binds the head the reviewer judged. A push that only merges main in (to pick up a CI
 * fix) moves the head and made every verdict stale, though the diff the reviewer read is the same
 * one. A verdict now counts on the new head when the PR's net diff there is the diff it reviewed:
 * the `git patch-id --stable` of `git diff merge-base(base, head)..head` is equal on both heads.
 *
 * It fails closed. A diff that cannot be computed on either head, a binary change, an empty diff,
 * or any difference keeps the verdict stale. `git patch-id` ignores whitespace, so a second
 * fingerprint over the exact added and removed lines (no context, whitespace kept) must match too:
 * a one-character whitespace edit inside a string is a different diff.
 *
 * The stored verdict is never rewritten. The check reads it with `carriedFrom` set, and each carry
 * is written once as a `review.carry-forward` audit row; a carry whose row cannot be written is not
 * applied.
 *
 * @task T14908
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { ReviewVerdict } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';

/** The audit action a carry-forward is recorded under (T14908). */
export const REVIEW_CARRY_FORWARD_ACTION = 'review.carry-forward';

/** What identifies a PR head's net diff (T14908). */
export interface PatchFingerprint {
  /** `git patch-id --stable` of the net diff. */
  patchId: string;
  /** sha256 of the exact added and removed lines, whitespace kept (`patch-id` ignores whitespace). */
  contentSha256: string;
}

/** Runs `git` with arguments in a work tree and returns its stdout; throws on failure. */
export type GitRunner = (args: string[], cwd: string, input?: string) => string;

/** The default {@link GitRunner}: bounded `git` in the work tree. */
export const runGit: GitRunner = (args, cwd, input) =>
  execFileSync(
    'git',
    args,
    boundedExecOptions({
      cwd,
      encoding: 'utf-8',
      ...(input !== undefined ? { input } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    }),
  );

const SHA = /^[0-9a-f]{40}$/;

/** The diff lines that carry a change: file headers, modes, and every added or removed line. */
const CHANGE_LINE = /^(diff --git |[+-]|new file mode|deleted file mode|old mode|new mode)/;

/**
 * The fingerprint of `sha`'s net diff against `baseRef`, or null when it cannot be computed
 * (T14908): an unknown commit, no merge base, a binary change, an empty diff or a git failure.
 *
 * @param cwd - A work tree of the repository.
 * @param baseRef - The PR's base ref (`origin/main`).
 * @param sha - The PR head.
 * @param run - The `git` runner (tests inject one).
 * @returns The fingerprint, or null.
 * @task T14908
 */
export function gitPatchFingerprint(
  cwd: string,
  baseRef: string,
  sha: string,
  run: GitRunner = runGit,
): PatchFingerprint | null {
  try {
    if (!SHA.test(sha)) return null;
    const base = run(['merge-base', baseRef, sha], cwd).trim();
    if (!SHA.test(base)) return null;
    const flags = [
      '--no-color',
      '--no-ext-diff',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
    ];
    const diff = run(['diff', ...flags, base, sha], cwd);
    const exact = run(['diff', '-U0', ...flags, base, sha], cwd);
    if (diff === '' || exact === '') return null;
    if (/^(GIT binary patch|Binary files )/m.test(diff + exact)) return null;
    const patchId = run(['patch-id', '--stable'], cwd, diff).split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{40,64}$/.test(patchId)) return null;
    const lines = exact.split('\n').filter((l) => CHANGE_LINE.test(l));
    return {
      patchId,
      contentSha256: createHash('sha256').update(lines.join('\n')).digest('hex'),
    };
  } catch {
    return null;
  }
}

/** One carried verdict, for the audit row and the output. */
interface CarryRow {
  verdict: ReviewVerdict;
  from: string;
  fingerprint: PatchFingerprint;
}

/** The audit key of a carry: one row per verdict, new head and patch-id. */
const carryKey = (verdictId: string, toHeadSha: string, patchId: string): string =>
  verdictId + '|' + toHeadSha + '|' + patchId;

/**
 * Writes one `review.carry-forward` row per carry not yet recorded.
 *
 * @throws When the audit log cannot be read or written, so the caller does not apply the carry.
 */
async function recordCarries(
  projectRoot: string,
  prNumber: number,
  taskId: string,
  toHeadSha: string,
  rows: readonly CarryRow[],
): Promise<void> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const have = new Set<string>();
  for (const row of await accessor.queryAuditLog({
    taskIds: [taskId],
    actions: [REVIEW_CARRY_FORWARD_ACTION],
  })) {
    try {
      const d = JSON.parse(row.detailsJson ?? 'null') as {
        verdictId?: unknown;
        toHeadSha?: unknown;
        patchId?: unknown;
      } | null;
      if (
        typeof d?.verdictId === 'string' &&
        typeof d.toHeadSha === 'string' &&
        typeof d.patchId === 'string'
      )
        have.add(carryKey(d.verdictId, d.toHeadSha, d.patchId));
    } catch {
      // An unreadable row records nothing.
    }
  }
  const env = process.env;
  for (const { verdict, from, fingerprint } of rows) {
    if (have.has(carryKey(verdict.id, toHeadSha, fingerprint.patchId))) continue;
    const createdAt = new Date().toISOString();
    await accessor.appendLog({
      action: REVIEW_CARRY_FORWARD_ACTION,
      taskId,
      actor: env['CLEO_AGENT_ID'] || env['CLEO_SESSION_ID'] || 'cleo',
      sessionId: env['CLEO_SESSION_ID'] ?? null,
      timestamp: createdAt,
      details: {
        id: randomUUID(),
        taskId,
        prNumber,
        verdictId: verdict.id,
        ac: verdict.ac,
        fromHeadSha: from,
        toHeadSha,
        patchId: fingerprint.patchId,
        contentSha256: fingerprint.contentSha256,
        createdAt,
      },
    });
  }
}

/**
 * The task's verdicts on a PR as they read on `headSha` (T14908): a verdict recorded on an older
 * head whose net diff equals the head's reads as on `headSha`, with `carriedFrom` set. Every other
 * verdict is returned as it is. Nothing carries when the deps cannot fingerprint, when either
 * fingerprint is missing, or when the carry cannot be recorded.
 *
 * @param projectRoot - Project root.
 * @param prNumber - The PR.
 * @param taskId - The task.
 * @param verdicts - The stored verdicts (`reviewVerdictsFor`).
 * @param headSha - The PR head being judged.
 * @param deps - Reads each head's fingerprint (`prPatchIds`).
 * @param opts - `record: false` applies a carry without writing its audit row (a dry run that acts on nothing).
 * @returns The verdicts, carried ones projected onto `headSha`.
 * @task T14908
 */
export async function carryVerdictsForward(
  projectRoot: string,
  prNumber: number,
  taskId: string,
  verdicts: readonly ReviewVerdict[],
  headSha: string,
  deps: {
    prPatchIds?(
      cwd: string,
      prNumber: number,
      shas: readonly string[],
    ): Promise<ReadonlyMap<string, PatchFingerprint | null>>;
  },
  opts: { record?: boolean } = {},
): Promise<ReviewVerdict[]> {
  const older = [...new Set(verdicts.filter((v) => v.headSha !== headSha).map((v) => v.headSha))];
  if (older.length === 0 || !deps.prPatchIds) return [...verdicts];
  try {
    const prints = await deps.prPatchIds(projectRoot, prNumber, [headSha, ...older]);
    const now = prints.get(headSha);
    if (!now) return [...verdicts];
    const same = new Set(
      older.filter((sha) => {
        const was = prints.get(sha);
        return (
          was != null && was.patchId === now.patchId && was.contentSha256 === now.contentSha256
        );
      }),
    );
    if (same.size === 0) return [...verdicts];
    const carried = verdicts.filter((v) => same.has(v.headSha));
    if (opts.record !== false)
      await recordCarries(
        projectRoot,
        prNumber,
        taskId,
        headSha,
        carried.map((verdict) => ({ verdict, from: verdict.headSha, fingerprint: now })),
      );
    return verdicts.map((v) =>
      same.has(v.headSha)
        ? {
            ...v,
            headSha,
            carriedFrom: {
              headSha: v.headSha,
              patchId: now.patchId,
              contentSha256: now.contentSha256,
            },
          }
        : v,
    );
  } catch {
    // Fail closed: nothing carries when a diff or the audit row cannot be had.
    return [...verdicts];
  }
}
