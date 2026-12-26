/**
 * Carrying a review verdict forward to a new PR head whose net diff did not change (T14908).
 *
 * A verdict binds the head the reviewer judged. A push that only merges main in (to pick up a CI
 * fix) moves the head and made every verdict stale, though the diff the reviewer read is the same
 * one. A verdict now counts on the new head when the PR's net diff there is the diff it reviewed:
 * the `git patch-id --stable` of `git diff merge-base(base, head)..head` is equal on both heads.
 *
 * It fails closed. A diff that cannot be computed on either head, a binary change, an empty diff,
 * or any difference keeps the verdict stale. `git patch-id` ignores whitespace and the breaks
 * between lines, so a second fingerprint must match too. It hashes the exact changed lines, byte for
 * byte (a one-character whitespace edit inside a string is a different diff), together with the
 * hunks' shape: their three lines of context and changed lines with line breaks kept and whitespace
 * folded within each line. Neither fingerprint sees where a hunk sits, so a hunk whose pre-image
 * (context and removed lines, folded as patch-id folds them) matches more than one place in its
 * base file never carries.
 *
 * The stored verdict is never rewritten. The check reads it with `carriedFrom` set, and each carry
 * is written once as a `review.carry-forward` audit row; a carry whose row cannot be written is not
 * applied.
 *
 * @task T14908
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ReviewCarry, ReviewVerdict } from '@cleocode/contracts';
import { boundedExecOptions } from '@cleocode/paths';

/** The audit action a carry-forward is recorded under (T14908). */
export const REVIEW_CARRY_FORWARD_ACTION = 'review.carry-forward';

/** What identifies a PR head's net diff (T14908). */
export interface PatchFingerprint {
  /** `git patch-id --stable` of the net diff (three lines of context, whitespace ignored). */
  patchId: string;
  /**
   * sha256 of the exact changed lines (file headers, modes, every added or removed line, byte for
   * byte: `patch-id` ignores whitespace) and of the hunks' line boundaries (`patch-id` ignores the
   * breaks between context lines too).
   */
  contentSha256: string;
}

/**
 * Runs `git` with arguments in a work tree and returns its stdout; throws on failure. Text in and
 * out is latin1, one character per byte, so no byte of a diff is lost to decoding.
 */
export type GitRunner = (args: string[], cwd: string, input?: string) => string;

/**
 * The default {@link GitRunner}: bounded, synchronous `git` in the work tree. Module-private: the
 * atomic `runGit` primitive lives in `tools/shell.ts` (async, no stdin), and `patch-id` needs stdin.
 */
const gitSync: GitRunner = (args, cwd, input) =>
  execFileSync(
    'git',
    args,
    boundedExecOptions({
      cwd,
      encoding: 'latin1',
      // Nothing outside the commits may change what a diff shows: no system attributes, no
      // replaced objects, no context width from the environment.
      env: {
        ...process.env,
        GIT_ATTR_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_DIFF_OPTS: undefined,
      },
      ...(input !== undefined ? { input: Buffer.from(input, 'latin1') } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    }),
  );

const SHA = /^[0-9a-f]{40}$/;

/**
 * The diff lines that carry a change: file headers, modes, every added or removed line, and the
 * `\ No newline at end of file` marker (without it `new` and `new\n` read the same).
 */
const CHANGE_LINE = /^(diff --git |[+-]|\\|new file mode|deleted file mode|old mode|new mode)/;

/**
 * Config pinned on every fingerprint diff, so the clone's settings cannot change a diff's shape:
 * context width, hunk merging, algorithm, blank context lines, relative paths, prefixes.
 */
const DIFF_CONFIG = [
  '-c',
  'diff.context=3',
  '-c',
  'diff.interHunkContext=0',
  '-c',
  'diff.algorithm=myers',
  '-c',
  'diff.suppressBlankEmpty=false',
  '-c',
  'diff.relative=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'core.quotePath=false',
];

/** The flags every fingerprint diff is taken with: no drivers, no renames, submodules shown. */
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-renames',
  '--no-textconv',
  '--ignore-submodules=none',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--diff-algorithm=myers',
  '--inter-hunk-context=0',
  '--no-relative',
];

/** Whitespace removed, as `git patch-id` removes it from each line. */
const fold = (l: string): string => l.replace(/\s+/g, '');

/**
 * True when every hunk of `diff` sits at the one place in its base file that its pre-image (context
 * and removed lines) matches. A hunk whose pre-image occurs more than once could be the same text
 * applied in another, identically framed place, which neither patch-id nor the changed lines can
 * tell apart, so such a diff is never carried. A quoted (unusual) path also fails.
 */
function hunksUnambiguous(diff: string, base: string, cwd: string, run: GitRunner): boolean {
  // Compared as `git patch-id` compares them, with all whitespace removed: two places that differ
  // only in whitespace give the same patch-id, so a pre-image matching both is ambiguous.
  const files = new Map<string, string[]>();
  let path: string | null = null;
  let pre: string[] | null = null;
  const settle = (): boolean => {
    if (path === null || pre === null || pre.length === 0) return true;
    let text = files.get(path);
    if (text === undefined) {
      const raw = run(['cat-file', 'blob', base + ':' + path], cwd);
      // A final newline ends the last line; it does not start an empty one.
      text = (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n').map(fold);
      files.set(path, text);
    }
    let found = 0;
    for (let i = 0; i + pre.length <= text.length && found < 2; i++)
      if (pre.every((l, j) => text?.[i + j] === l)) found++;
    return found === 1;
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (!settle()) return false;
      path = null;
      pre = null;
    } else if (line.startsWith('--- ') && pre === null) {
      // git ends a path that contains a space with a tab.
      const name = line.slice(4).replace(/\t$/, '');
      if (name === '/dev/null') path = null;
      else if (name.startsWith('a/')) {
        // The diff is read as latin1 (bytes); git paths are UTF-8. A path whose bytes are not
        // UTF-8 that round-trips cannot be named to cat-file exactly, so the diff does not carry.
        const bytes = Buffer.from(name.slice(2), 'latin1');
        const utf8 = bytes.toString('utf-8');
        if (!Buffer.from(utf8, 'utf-8').equals(bytes)) return false;
        path = utf8;
      } else return false;
    } else if (line.startsWith('@@')) {
      if (!settle()) return false;
      pre = [];
    } else if (pre !== null && (line.startsWith(' ') || line.startsWith('-'))) {
      pre.push(fold(line.slice(1)));
    }
  }
  return settle();
}

/**
 * The fingerprint of `sha`'s net diff against `baseRef`, or null when it cannot be computed or must
 * not carry (T14908): an unknown commit, no merge base, a binary change, an empty diff, a hunk whose
 * place in its file is ambiguous, or a git failure.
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
  run: GitRunner = gitSync,
): PatchFingerprint | null {
  try {
    if (!SHA.test(sha)) return null;
    const base = run(['merge-base', baseRef, sha], cwd).trim();
    if (!SHA.test(base)) return null;
    const diff = run([...DIFF_CONFIG, 'diff', '-U3', ...DIFF_FLAGS, base, sha], cwd);
    const exact = run([...DIFF_CONFIG, 'diff', '-U0', ...DIFF_FLAGS, base, sha], cwd);
    if (diff === '' || exact === '') return null;
    if (/^(GIT binary patch|Binary files )/m.test(diff + exact)) return null;
    if (!hunksUnambiguous(diff, base, cwd, run)) return null;
    const patchId = run(['patch-id', '--stable'], cwd, diff).split(/\s+/)[0] ?? '';
    if (!/^[0-9a-f]{40,64}$/.test(patchId)) return null;
    const lines = exact.split('\n').filter((l) => CHANGE_LINE.test(l));
    // patch-id also drops the line breaks between context lines (`a`,`bc` reads as `ab`,`c`); the
    // hunks with their line boundaries, whitespace folded within each line, keep them apart.
    // A `\ No newline` marker after an unchanged context line is main's business, not the PR's;
    // the changed lines above keep the markers that follow an added or removed line.
    const diffLines = diff.split('\n');
    const shape = diffLines.flatMap((l, i) =>
      l.startsWith('index ')
        ? []
        : l.startsWith('@@')
          ? ['@@']
          : l.startsWith('\\') && diffLines[i - 1]?.startsWith(' ')
            ? []
            : /^[ +-]/.test(l) && !/^(\+\+\+|---) /.test(l)
              ? [l[0] + fold(l.slice(1))]
              : [l],
    );
    return {
      patchId,
      contentSha256: createHash('sha256')
        .update(Buffer.from(lines.join('\n') + '\n\0\n' + shape.join('\n'), 'latin1'))
        .digest('hex'),
    };
  } catch {
    return null;
  }
}

/**
 * Whether every PR commit lies in fromSha..head and fromSha is an ancestor of head (T15055):
 * the PR carries no commit that the hand-off head `fromSha` already held or that is not
 * descended from it. Null when git cannot answer (a missing object).
 *
 * @param cwd - A clone holding both commits ({@link fetchPrRefs}).
 * @param fromSha - The branch head recorded at hand-off.
 * @param head - The PR head.
 * @param oids - The PR's commit shas.
 * @param run - The git runner.
 */
export function prCommitsDescendFrom(
  cwd: string,
  fromSha: string,
  head: string,
  oids: readonly string[],
  run: GitRunner = gitSync,
): boolean | null {
  if (!SHA.test(fromSha) || !SHA.test(head) || !oids.every((o) => SHA.test(o))) return null;
  try {
    run(['cat-file', '-e', fromSha + '^{commit}'], cwd);
    run(['cat-file', '-e', head + '^{commit}'], cwd);
  } catch {
    return null;
  }
  try {
    run(['merge-base', '--is-ancestor', fromSha, head], cwd);
  } catch {
    return false;
  }
  try {
    const after = new Set(
      run(['rev-list', head, '^' + fromSha], cwd)
        .split('\n')
        .map((l) => l.trim()),
    );
    return oids.every((o) => after.has(o));
  } catch {
    return null;
  }
}

/**
 * Fetch a PR's base and head refs into the clone (T14908), so each head and its merge base can be
 * fingerprinted. A failed fetch (offline, no remote) leaves what the clone has.
 *
 * @param cwd - A work tree of the repository.
 * @param base - The PR's base branch name.
 * @param prNumber - The PR.
 * @param run - The `git` runner (tests inject one).
 * @task T14908
 */
export function fetchPrRefs(
  cwd: string,
  base: string,
  prNumber: number,
  run: GitRunner = gitSync,
): void {
  try {
    run(['fetch', '--no-tags', 'origin', base, 'refs/pull/' + prNumber + '/head'], cwd);
  } catch {
    // Offline or no remote: fall through to what the clone has.
  }
}

/** The commits a PR's three-dot diff is taken between, as GitHub reports them. */
export interface PrRefs {
  /** The base branch name. */
  base: string;
  /** `baseRefOid`. */
  baseSha: string;
  /** `headRefOid`. */
  headSha: string;
}

/**
 * The merge base of a PR's base and head (T15609), fetching both only when this clone lacks them.
 *
 * @param cwd - A work tree of the repository.
 * @param prNumber - The PR.
 * @param pr - The PR's base and head.
 * @param run - The `git` runner.
 * @returns The merge base sha.
 * @throws When git lacks a commit after the fetch, or finds no merge base.
 * @task T15609
 */
function prMergeBase(cwd: string, prNumber: number, pr: PrRefs, run: GitRunner): string {
  const mergeBase = (): string => run(['merge-base', pr.baseSha, pr.headSha], cwd).trim();
  let sha: string;
  try {
    sha = mergeBase();
  } catch {
    fetchPrRefs(cwd, pr.base, prNumber, run);
    sha = mergeBase();
  }
  // @sync-invariant none:input-shape a PR with no merge base is refused before anything is written
  if (!SHA.test(sha)) throw new Error('git merge-base printed no commit');
  return sha;
}

/** A PR's three-dot diff and the commit it was taken from (T15609). */
export interface PrDiff {
  /** The unified diff at the PR head. */
  diff: string;
  /** The merge base of the PR's base and head. */
  mergeBaseSha: string;
}

/** A PR's diff as local git reads it ({@link localPrDiff}). */
export interface LocalPrDiff {
  /** What `origin`'s `refs/pull/<n>/head` points at. */
  localHead: string;
  /** The diff, or null when `localHead` is not the head asked for. */
  read: PrDiff | null;
}

/** Git's defaults, which GitHub diffs with, whatever this clone configures. */
const GH_DIFF_ARGS = [
  ...DIFF_CONFIG,
  '-c',
  'core.quotePath=true',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.bigFileThreshold=1g',
  '-c',
  'diff.indentHeuristic=true',
  '-c',
  'diff.renameLimit=1000',
  'diff',
  '-U3',
  ...DIFF_FLAGS,
  '--find-renames',
  '-O/dev/null',
  '--submodule=short',
  '--full-index',
];

/** No blob, or the empty blob: a file added or removed empty has no hunk to show. */
const NO_CONTENT = /^(0{40}|e69de29bb2d1d6434b8b29ae775ad8c2e48c5391)$/;

/**
 * A PR's three-dot diff from local git, shaped as `gh pr diff` prints it (T15609): renames
 * detected, a binary file named but not printed. GitHub refuses a diff over 20,000 lines; git has
 * no limit.
 *
 * Every changed file's content is shown or the diff is refused. Git attributes (`-diff` in
 * `.git/info/attributes` or a `.gitattributes`) can print a text file as "Binary files differ",
 * and no option turns all of them off. So a file with no hunk is taken again with `--text`, unless
 * its blob is binary by git's own test. `--text` for every file would print real binaries as bytes.
 *
 * @param cwd - A work tree of the repository.
 * @param prNumber - The PR.
 * @param pr - The PR's base and head.
 * @param run - The `git` runner (tests inject one).
 * @returns The head `origin` serves for the PR, and the diff when it is `pr.headSha`.
 * @throws When git cannot reach `origin`, lacks a commit, finds no merge base or hides a change.
 * @task T15609
 */
export function localPrDiff(
  cwd: string,
  prNumber: number,
  pr: PrRefs,
  run: GitRunner = gitSync,
): LocalPrDiff {
  const ref = 'refs/pull/' + prNumber + '/head';
  const localHead = run(['ls-remote', 'origin', ref], cwd).split(/\s/)[0] ?? '';
  if (localHead !== pr.headSha) return { localHead, read: null };
  const from = prMergeBase(cwd, prNumber, pr, run);
  const files = (...flags: string[]): string[] =>
    run([...GH_DIFF_ARGS, ...flags, from, pr.headSha], cwd).split(/(?<=\n)(?=diff --git )/);
  // Git's own test: a NUL in the first 8000 bytes.
  const isBinary = (blob: string): boolean =>
    !NO_CONTENT.test(blob) && run(['cat-file', 'blob', blob], cwd).slice(0, 8000).includes('\0');
  let asText: string[] | undefined;
  const shown = files().map((file, i) => {
    const blobs = /^index ([0-9a-f]{40})\.\.([0-9a-f]{40})/m.exec(file)?.slice(1);
    // No index line: a pure rename or mode change.
    if (blobs === undefined || file.includes('\n@@ ')) return file;
    if (blobs.every((b) => NO_CONTENT.test(b)) || blobs.some(isBinary)) return file;
    asText ??= files('--text');
    const text = asText[i] ?? '';
    const name = file.split('\n', 1)[0] ?? '';
    if (!text.startsWith(name + '\n') || !text.includes('\n@@ '))
      // @sync-invariant none:input-shape a diff that hides a change is refused before anything is written
      throw new Error('git hides the changed text of ' + name);
    return text;
  });
  // The runner reads bytes as latin1; gh's diff is read as UTF-8.
  const diff = Buffer.from(shown.join(''), 'latin1').toString('utf-8');
  return { localHead, read: { diff, mergeBaseSha: from } };
}

/**
 * Every verdict reading on `headSha` that was carried from an older head (T14908), per criterion in
 * the order recorded, so a carried verdict that decides the outcome (a carried unmet that still
 * blocks a later met, say) is always shown. `review check`, the merge sweep and the review dispatch
 * all list these.
 *
 * @param verdicts - Verdicts as read on `headSha` ({@link carryVerdictsForward}).
 * @param acs - The criteria judged.
 * @param headSha - The head judged.
 * @returns One entry per carried verdict on the head.
 * @task T14908
 */
export function carriesOn(
  verdicts: readonly ReviewVerdict[],
  acs: readonly string[],
  headSha: string,
): ReviewCarry[] {
  const out: ReviewCarry[] = [];
  for (const ac of acs)
    for (const v of verdicts
      .filter((x) => x.ac === ac && x.headSha === headSha && x.carriedFrom !== undefined)
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt)))
      if (v.carriedFrom !== undefined)
        out.push({
          ac,
          verdictId: v.id,
          fromHeadSha: v.carriedFrom.headSha,
          toHeadSha: headSha,
          patchId: v.carriedFrom.patchId,
        });
  return out;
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
 * The audit row id of a carry: derived from verdict, new head and patch-id, so the row's primary key
 * makes the carry unique (two concurrent checks cannot both record it, and no page limit hides it).
 */
export const carryRowId = (verdictId: string, toHeadSha: string, patchId: string): string =>
  'log-carry-' +
  createHash('sha256')
    .update(carryKey(verdictId, toHeadSha, patchId))
    .digest('hex')
    .slice(0, 32);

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
  const recorded = async (id: string): Promise<boolean> =>
    (await accessor.queryAuditLog({ ids: [id], limit: 1 })).length > 0;
  const { checkedEnvSessionId } = await import('../store/session-store.js');
  const sessionId = await checkedEnvSessionId(projectRoot);
  for (const { verdict, from, fingerprint } of rows) {
    const id = carryRowId(verdict.id, toHeadSha, fingerprint.patchId);
    if (await recorded(id)) continue;
    const createdAt = new Date().toISOString();
    try {
      await accessor.appendLog({
        id,
        action: REVIEW_CARRY_FORWARD_ACTION,
        taskId,
        actor: process.env['CLEO_AGENT_ID'] || sessionId || 'cleo',
        sessionId,
        timestamp: createdAt,
        details: {
          id,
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
    } catch (err) {
      // A concurrent check recorded the same carry first (primary-key conflict): recorded once.
      if (!(await recorded(id))) throw err;
    }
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
