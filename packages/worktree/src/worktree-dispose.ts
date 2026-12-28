/**
 * The one worktree disposal engine (T13924, durability C-F2).
 *
 * Every path that deletes a worktree (complete, cancel, `worktree destroy`,
 * `worktree prune --orphaned`, the merge sweep, gc and the sentient prune)
 * calls {@link disposeWorktree}. It removes a worktree only with proof that
 * nothing in it is lost:
 *
 * - **guard**: nothing outside links into it and no evidence lives only there
 *   ({@link guardWorktreeDisposal}, T13696/T13700);
 * - **not in use**: the caller's in-use probe (a live task lock or claim)
 *   answers `null`; a probe that throws counts as in use;
 * - **content**: no tracked change, and every untracked or ignored path is
 *   either `node_modules`, CLEO's pnpm provisioning (`.pnpm-store/` and the
 *   unchanged `.npmrc` naming it), rebuildable output of a merged checkout,
 *   an append-only audit log whose lines are copied to the main checkout before
 *   removal (T15729), or the identical tree in the main checkout ({@link unprovenContent});
 * - **commits**: every commit HEAD reaches is also held by a remote-tracking
 *   ref or the project's local default branch ({@link unpreservedCommits}).
 *
 * Every probe fails closed: a git or read error is "not proven", never clean.
 * Without proof the worktree is kept with the failing clause named. With
 * `force` (`cleo worktree destroy --force` only) the unpreserved work is
 * archived first, a ref under `refs/cleo/archive/` plus a patch and a receipt
 * under `<projectRoot>/.cleo/archive/worktrees/`, and the worktree is removed
 * only once the archive is verified.
 *
 * Nothing else in the repository may call the raw removals (arch gate 41,
 * `scripts/lint-no-raw-worktree-removal.mjs`).
 *
 * @task T13924
 * @task T14276
 */

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path';
import type {
  DisposeWorktreeOptions,
  DisposeWorktreeResult,
  WorktreeArchiveReceipt,
  WorktreeProofReads,
} from '@cleocode/contracts';
import {
  boundedExecOptions,
  isWorkerMcpClaudeSettings,
  WORKER_MCP_CLAUDE_IGNORE,
  WORKER_MCP_CODEX_IGNORE,
  WORKER_MCP_CODEX_MARKER,
  WORKER_MCP_PROFILE_FILES,
} from '@cleocode/paths';
import {
  destroyWorktree as napiDestroyWorktree,
  removeDir as napiRemoveDir,
} from './napi-binding.js';
import { computeProjectHash, resolveTaskWorktreePath } from './paths.js';
import { describeDisposalBlockers, guardWorktreeDisposal } from './worktree-dependents.js';
import { releaseWorktreeTaskLock, withWorktreeTaskLockHeld } from './worktree-lock.js';
import { pnpmProvisioningProbe, readPnpmStoreProvisioning } from './worktree-pnpm.js';

/** A probe that could not answer: git failed (T14274 classifies these `unknown`). */
const GIT_STATUS_FAILED = 'git status failed';
const GIT_CANNOT_READ = 'git cannot read the checkout';
const GIT_CANNOT_COUNT = 'git cannot count commits held elsewhere';
const PROBE_FAILURES: ReadonlySet<string> = new Set([
  GIT_STATUS_FAILED,
  GIT_CANNOT_READ,
  GIT_CANNOT_COUNT,
]);

/** Variables that point git at another repository than `-C` names (T14189). */
const GIT_AMBIENT_REPO_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
];

/** The process environment without the variables in {@link GIT_AMBIENT_REPO_VARS}. */
function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_AMBIENT_REPO_VARS) delete env[key];
  return { ...env, ...extra };
}

/** The exec options every proof git call runs with. */
function gitOptions(env?: NodeJS.ProcessEnv) {
  return boundedExecOptions({
    env: env ?? gitEnv(),
    encoding: 'utf8' as const,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
  });
}

/** Run git without optional index writes; untrimmed stdout, or `null` on any failure. */
function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], gitOptions(env));
  } catch {
    return null;
  }
}

/** {@link git} without blocking the event loop, so a listing can run proofs' reads side by side (T15084). */
function gitAsync(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', ['--no-optional-locks', '-C', cwd, ...args], gitOptions(), (err, stdout) =>
      done(err ? null : stdout),
    );
  });
}

/**
 * A proof written once over its git reads (T15084): it yields each git
 * argument list and receives that call's untrimmed stdout, or `null` when git
 * failed, then returns its answer. {@link runGitSteps} answers it with
 * blocking calls, {@link runGitStepsAsync} with concurrent ones.
 */
type GitSteps<T> = Generator<string[], T, string | null>;

/** Run a {@link GitSteps} proof in `cwd` with blocking git calls. */
function runGitSteps<T>(cwd: string, steps: GitSteps<T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next(git(cwd, step.value));
  return step.value;
}

/** Run a {@link GitSteps} proof in `cwd` without blocking the event loop. */
async function runGitStepsAsync<T>(cwd: string, steps: GitSteps<T>): Promise<T> {
  let step = steps.next();
  while (!step.done) step = steps.next(await gitAsync(cwd, step.value));
  return step.value;
}

// ---------------------------------------------------------------------------
// Content proof (moved from core's worktree/prune.ts, T14142 / T14146)
// ---------------------------------------------------------------------------

/**
 * What one cleanup run may spend proving trees identical (T14146). Shared
 * across every checkout the run inspects; once spent, the rest is unproven.
 */
export interface CompareBudget {
  /** Entries (files, directories, links) still allowed. */
  entries: number;
  /** File bytes still allowed to be read. */
  bytes: number;
}

/**
 * A fresh per-run budget: 200 000 entries and 2 GiB of file bytes.
 *
 * @returns A budget to share across one run's checks.
 */
export function newCompareBudget(): CompareBudget {
  return { entries: 200_000, bytes: 2 * 1024 * 1024 * 1024 };
}

/** A single file larger than this is never read to prove it identical (64 MiB). */
const MAX_COMPARED_FILE_BYTES = 64 * 1024 * 1024;

/** Output directories the build writes, at the root or in a workspace package. */
const REGENERABLE_DIRS = new Set(['dist', '.turbo', 'coverage']);

/**
 * Build output a merged, clean checkout can always rebuild from its source,
 * so losing it loses nothing (T14146): `dist/`, `.turbo/` and `coverage/`
 * (and anything inside them), and `*.tsbuildinfo` files, only where the build
 * writes them: the checkout root or a `packages/<name>/` root. The same name
 * deeper down (`secrets/dist/key.pem`) is not build output and stays strict.
 * A project adds its own output with `build.outputPaths` (T14627,
 * {@link declaredOutputPaths}): a path at or under a declared glob counts too.
 *
 * @param rel - Path relative to the checkout root, `/`-separated.
 * @param declared - The project's declared build-output globs.
 * @returns Whether the path is rebuildable output.
 */
export function isRegenerable(rel: string, declared: readonly string[] = []): boolean {
  const parts = rel.split('/');
  // The output's own root: `dist`, or `packages/<name>/dist`.
  const base = parts[0] === 'packages' ? 2 : 0;
  if (parts.length > base && REGENERABLE_DIRS.has(parts[base] ?? '')) return true;
  if (parts.length === base + 1 && rel.endsWith('.tsbuildinfo')) return true;
  // The path, or a directory above it, matches a declared glob.
  for (let i = parts.length; i > 0; i--) {
    const prefix = parts.slice(0, i).join('/');
    if (declared.some((glob) => matchesGlob(prefix, glob))) return true;
  }
  return false;
}

/** First line cargo writes to the `CACHEDIR.TAG` of every target directory. */
const CARGO_TARGET_TAG = 'Signature: 8a477f597d28d172789f06886806bc55';

/**
 * Tool output the checkout itself proves rebuildable (T15347, T15729): a cargo
 * `target/` carrying cargo's own tag, a `*.node` addon beside a `Cargo.toml`,
 * a `.svelte-kit/` beside its config, and CLEO's own `.cleo/cache/`. The name
 * alone is never enough, and a read error is not proof.
 */
function isToolOutput(checkout: string, rel: string): boolean {
  if (rel === '.cleo/cache' || rel.startsWith('.cleo/cache/')) return true;
  const dir = join(checkout, dirname(rel));
  const beside = (name: string): boolean => lstatSync(join(dir, name)).isFile();
  try {
    const entry = lstatSync(join(checkout, rel));
    if (basename(rel) === 'target') {
      const tag = join(checkout, rel, 'CACHEDIR.TAG');
      return (
        entry.isDirectory() &&
        beside('Cargo.toml') &&
        readFileSync(tag, 'utf8').startsWith(CARGO_TARGET_TAG)
      );
    }
    if (rel.endsWith('.node')) return entry.isFile() && beside('Cargo.toml');
    if (basename(rel) === '.svelte-kit') return entry.isDirectory() && beside('svelte.config.js');
  } catch {
    return false;
  }
  return false;
}

/** CLEO's per-checkout audit secret: never copied, printed or archived (T15729). */
const AUDIT_SECRET = '.cleo/audit/.audit-secret';

/** Append-only logs whose lines a disposal copies into the main checkout first (T15729). */
const MERGED_LOGS: ReadonlySet<string> = new Set([
  '.cleo/audit/worktree-lifecycle.jsonl',
  '.cleo/audit/merge-attribution.jsonl',
]);

/** The non-empty lines of a regular log file, or `null` when it is not one, is too large or unreadable. */
function logLines(path: string): string[] | null {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > MAX_COMPARED_FILE_BYTES) return null;
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
  } catch {
    return null;
  }
}

/** The merge a merge-attribution line is about; the newest line of one merge wins. */
function attributedMerge(line: string): string | null {
  try {
    const { prNumber, mergeSha } = JSON.parse(line) as { prNumber?: number; mergeSha?: string };
    return prNumber !== undefined && mergeSha !== undefined ? `${prNumber} ${mergeSha}` : null;
  } catch {
    return null;
  }
}

/** Append the lines `file` lacks and read them back; whether it now holds every one. */
function appendMissing(file: string, lines: readonly string[]): boolean {
  const held = existsSync(file) ? logLines(file) : [];
  if (held === null) return false;
  const known = new Set(held);
  const missing = lines.filter((line) => !known.has(line));
  if (missing.length === 0) return true;
  mkdirSync(dirname(file), { recursive: true });
  // Close a last line that was cut short before adding to it.
  const open = held.length > 0 && !readFileSync(file, 'utf8').endsWith('\n');
  appendFileSync(file, `${open ? '\n' : ''}${missing.join('\n')}\n`);
  const after = new Set(logLines(file));
  return missing.every((line) => after.has(line));
}

/**
 * Copy a worktree's append-only log lines into the main checkout (T15729). A
 * line about a merge the main log already judged goes to `<log>.worktrees`
 * beside it, because appending it would replace the main log's verdict.
 *
 * @returns The log that could not be copied, or `null` when all were.
 */
function mergeLogs(
  worktreePath: string,
  projectRoot: string,
  logs: readonly string[],
): string | null {
  for (const rel of logs) {
    const main = join(projectRoot, rel);
    const lines = logLines(join(worktreePath, rel));
    const held = existsSync(main) ? logLines(main) : [];
    if (lines === null || held === null) return rel;
    const exact = new Set(held);
    const judged = new Set(held.map(attributedMerge));
    judged.delete(null);
    const older = lines.filter((l) => !exact.has(l) && judged.has(attributedMerge(l)));
    const rest = lines.filter((l) => !older.includes(l));
    try {
      if (!appendMissing(main, rest)) return rel;
      if (older.length > 0 && !appendMissing(`${main}.worktrees`, older)) return rel;
    } catch {
      return rel;
    }
  }
  return null;
}

/** The scratch directory a spawned Orca worker writes its report into (spawn-prompt.ts). */
const WORKER_SCRATCH_DIR = 'temp';
/** The one file CLEO's spawn prompt tells an Orca worker to write there. */
const WORKER_REPORT_FILE = 'cleo-worker-report.txt';
/** A worker report larger than this is never read to prove it ingested (1 MiB). */
const MAX_WORKER_REPORT_BYTES = 1024 * 1024;
/** The worker report's path relative to a checkout root (T14694). */
export const WORKER_REPORT_PATH = `${WORKER_SCRATCH_DIR}/${WORKER_REPORT_FILE}`;

/**
 * The bytes of a checkout's worker report, under the same rule the disposal
 * proof applies: a regular file (never a symlink) of at most 1 MiB at
 * {@link WORKER_REPORT_PATH}. `null` when absent, not a regular file, too
 * large or unreadable.
 *
 * @param checkout - Checkout root.
 * @returns The report bytes, or `null`.
 * @task T14694
 */
export function readWorkerReport(checkout: string): Buffer | null {
  try {
    const file = lstatSync(join(checkout, WORKER_REPORT_PATH));
    if (!file.isFile() || file.size > MAX_WORKER_REPORT_BYTES) return null;
    return readFileSync(join(checkout, WORKER_REPORT_PATH));
  } catch {
    return null;
  }
}

/**
 * Whether an ignored path is only the spawned worker's scratch report
 * (T14688), and whether CLEO holds it: `temp/` holding nothing but a regular
 * `cleo-worker-report.txt`, or that file itself. `ingested` when its sha256
 * is the digest of a report CLEO stored on a worker record for this checkout
 * (core stores only a valid, complete, manifest-backed report), so the copy
 * on disk is redundant; `not-ingested` when it is only the report but CLEO
 * holds no such copy (rejected, partial, blocked or never read), so the file
 * is the only one; `null` for anything else (another file, a subdirectory, a
 * symlink, a read error), which stays strict.
 *
 * @param checkout - Checkout root.
 * @param rel - Ignored path relative to the checkout root.
 * @param ingested - sha256 digests of the reports CLEO stored for this checkout.
 * @returns How the path relates to an ingested worker report.
 * @task T14688
 */
export function workerScratchReport(
  checkout: string,
  rel: string,
  ingested: readonly string[],
): 'ingested' | 'not-ingested' | null {
  if (rel !== WORKER_SCRATCH_DIR && rel !== WORKER_REPORT_PATH) return null;
  try {
    if (rel === WORKER_SCRATCH_DIR) {
      const dir = lstatSync(join(checkout, rel));
      const names = readdirSync(join(checkout, rel));
      if (!dir.isDirectory() || names.length !== 1 || names[0] !== WORKER_REPORT_FILE) return null;
    }
  } catch {
    return null;
  }
  const bytes = readWorkerReport(checkout);
  if (bytes === null) return null;
  const digest = createHash('sha256').update(bytes).digest('hex');
  return ingested.includes(digest) ? 'ingested' : 'not-ingested';
}

/**
 * Whether an untracked or ignored path is only a worker MCP profile CLEO wrote
 * for an Orca worker (T15081), and so regenerable. Each file must hold exactly
 * the bytes CLEO writes: `.claude/settings.local.json` as
 * {@link isWorkerMcpClaudeSettings} reads it, the self-ignoring
 * `.claude/.gitignore` and `.codex/.gitignore`, or a `.codex/config.toml` that
 * starts with CLEO's marker. Anything else (another key, an edited file, a
 * read error) stays strict. The main checkout is never consulted: it may hold
 * its own settings that no worktree copies.
 *
 * @param checkout - Checkout root.
 * @param rel - Path relative to the checkout root.
 * @returns True when the path is only CLEO's worker MCP profile.
 * @task T15081
 */
export function isWorkerMcpProfile(checkout: string, rel: string): boolean {
  const exact: Readonly<Record<string, (text: string) => boolean>> = {
    [WORKER_MCP_PROFILE_FILES.claude]: isWorkerMcpClaudeSettings,
    [WORKER_MCP_PROFILE_FILES.claudeIgnore]: (text) => text === WORKER_MCP_CLAUDE_IGNORE,
    [WORKER_MCP_PROFILE_FILES.codexIgnore]: (text) => text === WORKER_MCP_CODEX_IGNORE,
    [WORKER_MCP_PROFILE_FILES.codex]: (text) => text.startsWith(`${WORKER_MCP_CODEX_MARKER}\n`),
  };
  const matches = Object.hasOwn(exact, rel) ? exact[rel] : undefined;
  if (!matches) return false;
  try {
    return matches(readFileSync(join(checkout, rel), 'utf-8'));
  } catch {
    return false;
  }
}

/** Characters a declared build-output glob may use: names, `-`, `_`, `.`, `/`, `*` and `?`. */
const OUTPUT_PATH_CHARS = /^[A-Za-z0-9_\-.*?/]+$/;

/**
 * Why a declared build-output glob is refused, or `null` when it is accepted
 * (T14627). Only explicit build-output paths or plain globs qualify: a
 * relative path that starts with a literal segment (`dist`,
 * `packages/cant/napi`, `packages/*` + `/dist`), then named segments with `*`,
 * `**` and `?` (which never match a leading dot). Refused: an absolute path,
 * `..`, an empty segment, a wildcard in the first segment (`**`, `*`, `*` +
 * `/dist`: each reaches ignored content anywhere, such as `local/key.pem`),
 * a segment that starts with `.` (`.*`, `.env`), and any brace, bracket or
 * extglob syntax (`{.env,x}`, `[.]env`, `!(x)`, `@(…)`), each of which can
 * reach a dotfile such as `.env`.
 *
 * @param glob - One `build.outputPaths` entry.
 * @returns The refusal reason, or `null`.
 * @task T14627
 */
export function refuseOutputPath(glob: string): string | null {
  if (glob.length === 0) return 'empty glob';
  if (isAbsolute(glob) || glob.startsWith('/')) return `absolute path refused: ${glob}`;
  if (!OUTPUT_PATH_CHARS.test(glob)) {
    return `only names, '/', '*', '**' and '?' are allowed (no braces, brackets or extglobs): ${glob}`;
  }
  const first = glob.split('/')[0] ?? '';
  if (/[*?]/.test(first)) {
    return `the first segment must be a literal path, not a wildcard (e.g. dist or packages/*/dist): ${glob}`;
  }
  for (const segment of glob.split('/')) {
    if (segment === '') return `empty path segment refused: ${glob}`;
    if (segment === '..') return `'..' refused: ${glob}`;
    if (segment.startsWith('.')) return `a segment starting with '.' refused: ${glob}`;
  }
  return null;
}

/**
 * The build-output globs a project declares in the `build.outputPaths` of its
 * main checkout's `.cleo/project-context.json` (T14627), relative to the
 * checkout root (`path.matchesGlob`), e.g. `packages/cant/napi`. Read from the
 * main checkout, never from the worktree being judged. Fail-closed: a missing
 * or unreadable file, or a malformed field, declares nothing, and every glob
 * {@link refuseOutputPath} refuses is dropped (so it exempts nothing).
 *
 * @param projectRoot - The main checkout.
 * @returns The accepted globs, and each refused one with its reason.
 * @task T14627
 */
export function declaredOutputPaths(projectRoot: string): {
  globs: string[];
  refused: Array<{ glob: string; reason: string }>;
} {
  const none = { globs: [], refused: [] };
  let parsed: { build?: { outputPaths?: unknown } };
  try {
    parsed = JSON.parse(readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf8'));
  } catch {
    return none;
  }
  const declared = parsed?.build?.outputPaths;
  if (!Array.isArray(declared)) return none;
  const globs: string[] = [];
  const refused: Array<{ glob: string; reason: string }> = [];
  for (const glob of declared) {
    const reason = typeof glob === 'string' ? refuseOutputPath(glob) : 'not a string';
    if (reason === null) globs.push(glob as string);
    else refused.push({ glob: String(glob), reason });
  }
  return { globs, refused };
}

/**
 * Whether `a` and `b` hold the same tree: same names, same file bytes, same
 * symlink targets. Symlinks are compared, never followed. Any read error, an
 * oversized file or a spent budget answers `false` (unproven), never throws.
 */
function sameTree(a: string, b: string, budget: CompareBudget): boolean {
  const stack: Array<[string, string]> = [[a, b]];
  try {
    while (stack.length > 0) {
      const [x, y] = stack.pop() as [string, string];
      if (--budget.entries < 0) return false;
      const sx: Stats = lstatSync(x);
      const sy: Stats = lstatSync(y);
      if (sx.isSymbolicLink() || sy.isSymbolicLink()) {
        if (!sx.isSymbolicLink() || !sy.isSymbolicLink() || readlinkSync(x) !== readlinkSync(y)) {
          return false;
        }
      } else if (sx.isFile() && sy.isFile()) {
        if (sx.size !== sy.size || sx.size > MAX_COMPARED_FILE_BYTES) return false;
        budget.bytes -= sx.size * 2;
        if (budget.bytes < 0 || !readFileSync(x).equals(readFileSync(y))) return false;
      } else if (sx.isDirectory() && sy.isDirectory()) {
        const nx = readdirSync(x).sort();
        const ny = readdirSync(y).sort();
        if (nx.length !== ny.length || nx.some((n, i) => n !== ny[i])) return false;
        for (const n of nx) stack.push([join(x, n), join(y, n)]);
      } else {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

/** How {@link unprovenContent} treats ignored content (T14146). */
export interface UnprovenContentOptions {
  /** Shared per-run comparison budget; a fresh one when omitted. */
  budget?: CompareBudget;
  /** Ignored `node_modules` counts as redundant (worktrees, not repository copies). */
  exemptNodeModules?: boolean;
  /**
   * Ignored build output ({@link isRegenerable}) and a worker scratch report
   * CLEO ingested ({@link workerScratchReport}) count as redundant. Only for a
   * checkout whose commits are preserved: its source rebuilds the output.
   */
  exemptRegenerable?: boolean;
  /** Receives every ignored path accepted as rebuildable output (T15729). */
  regenerable?: string[];
  /** Receives every append-only log that must be copied before removal (T15729). */
  logs?: string[];
  /** The project's declared build-output globs ({@link declaredOutputPaths}). */
  outputPaths?: readonly string[];
  /** sha256 digests of the worker reports CLEO ingested for this checkout (T14688). */
  ingestedReports?: readonly string[];
  /** The checkout's status read, made ahead by a listing (T15084); read now when omitted. */
  status?: string | null;
  /** Whether its `.pnpm-store` is a real pnpm store, walked ahead by a listing (T15084); walked now when omitted. */
  pnpmStore?: boolean;
}

/** One `git status --porcelain -z --ignored=matching -uall` entry. */
interface StatusEntry {
  /** Two-letter status code (`??` untracked, `!!` ignored). */
  code: string;
  /** Path relative to the checkout root, without a trailing slash. */
  rel: string;
}

/** The status read every content proof parses. */
const STATUS_ARGS = ['status', '--porcelain', '-z', '-uall', '--ignored=matching'];

/** Every changed, untracked and ignored path of a checkout, or `null` when git fails. */
function statusEntries(path: string): StatusEntry[] | null {
  return parseStatus(git(path, STATUS_ARGS));
}

/** The entries of a {@link STATUS_ARGS} read, or `null` when the read failed. */
function parseStatus(out: string | null): StatusEntry[] | null {
  if (out === null) return null;
  return out
    .split('\0')
    .filter((e) => e.length > 0)
    .map((e) => ({ code: e.slice(0, 2), rel: e.slice(3).replace(/\/$/, '') }));
}

/**
 * What in a checkout is not proven redundant, or `null` when nothing is.
 *
 * Tracked changes never are; untracked content is when the main checkout
 * holds the identical tree at the same path, or (exempt by default) when it
 * is `node_modules`. Ignored content (which
 * `--porcelain` alone never lists: an edited `.env`, an agent's nested
 * `.claude/worktrees/x/`) is redundant only when exempted by `opts`
 * (`node_modules`, merged build output) or when the main checkout holds the
 * identical tree at the same path (what `.worktreeinclude` seeded, unchanged).
 * Fail-closed: a git or read error is unproven.
 *
 * @param path - Checkout root.
 * @param projectRoot - The main checkout seeded copies are compared against.
 * @param opts - Budget and exemptions (default: `node_modules` exempt, nothing else).
 * @returns Why the checkout must be kept, or `null`.
 * @task T14142
 * @task T14146
 */
export function unprovenContent(
  path: string,
  projectRoot: string,
  opts: UnprovenContentOptions = {},
): string | null {
  const budget = opts.budget ?? newCompareBudget();
  const exemptNodeModules = opts.exemptNodeModules !== false;
  const entries = opts.status !== undefined ? parseStatus(opts.status) : statusEntries(path);
  if (entries === null) return GIT_STATUS_FAILED;
  const provisioning = pnpmProvisioningProbe(path, opts.pnpmStore);
  for (const { code, rel } of entries) {
    const untrackedOrIgnored = code === '??' || code === '!!';
    // `node_modules` (a directory, or the symlink a `node_modules/` ignore
    // pattern misses) reinstalls from the lockfile: redundant in a worktree.
    if (untrackedOrIgnored && exemptNodeModules && rel.split('/').includes('node_modules'))
      continue;
    // CLEO's own pnpm provisioning (a real pnpm store directory, and the
    // `.npmrc` byte-for-byte as provisioning wrote it) is regenerated on demand (T14552).
    if (untrackedOrIgnored && provisioning(rel)) continue;
    // CLEO's worker MCP profile for an Orca worker is rewritten on every launch (T15081).
    if (untrackedOrIgnored && isWorkerMcpProfile(path, rel)) continue;
    // A tracked change is never redundant; an untracked or ignored path is
    // when the main checkout holds the identical tree (a copied receipt).
    if (code === '??') {
      if (sameTree(join(path, rel), join(projectRoot, rel), budget)) continue;
      return 'uncommitted or untracked changes';
    }
    if (code !== '!!') return 'uncommitted or untracked changes';
    if (
      opts.exemptRegenerable === true &&
      (isRegenerable(rel, opts.outputPaths) || isToolOutput(path, rel))
    ) {
      opts.regenerable?.push(rel);
      continue;
    }
    // The worker's scratch report, nothing else in temp/, once CLEO holds it (T14688).
    const scratch =
      opts.exemptRegenerable === true
        ? workerScratchReport(path, rel, opts.ingestedReports ?? [])
        : null;
    if (scratch === 'ingested') continue;
    if (!sameTree(join(path, rel), join(projectRoot, rel), budget)) {
      if (opts.logs && MERGED_LOGS.has(rel) && logLines(join(path, rel)) !== null) {
        opts.logs.push(rel);
        continue;
      }
      if (scratch === 'not-ingested') return `worker report not ingested by CLEO: ${rel}`;
      return `ignored content not in the main checkout: ${rel}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Commit proof
// ---------------------------------------------------------------------------

/** The checkout's branch (`null` when detached), or `undefined` when git fails. */
function currentBranch(path: string): string | null | undefined {
  const out = git(path, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (out === null) return undefined;
  const name = out.trim();
  return name === 'HEAD' ? null : name;
}

/**
 * The project's local default branch (`refs/heads/<name>`), or `null`: the
 * name `origin/HEAD` points at, else `main` or `master`, whichever exists
 * locally. The same order as core's `resolveOriginDefault`/`resolveBaseRef`
 * (git/base-ref.ts), which this package cannot import.
 */
function* localDefaultBranch(named?: string): GitSteps<string | null> {
  const symbolic = yield ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'];
  const fromOrigin = symbolic?.trim().replace(/^origin\//, '');
  // The probe order of core's getDefaultBranch (ADR-062).
  const candidates = named ? [named] : [fromOrigin, 'main', 'master', 'develop', 'trunk'];
  for (const name of candidates) {
    if (name && (yield ['rev-parse', '--verify', '-q', `refs/heads/${name}`]) !== null) {
      return `refs/heads/${name}`;
    }
  }
  return null;
}

/**
 * Whether the checkout's commits survive its removal, or why not.
 *
 * Every commit HEAD reaches must also be reachable from a remote-tracking ref
 * or from the project's local default branch (a local integration before any
 * push). Another local branch does not count: it is often a task branch this
 * engine, or `git branch -D`, removes later, which would chain the loss. An
 * unborn HEAD holds no commits. Fail-closed: any git error is "commits not
 * proven preserved".
 *
 * With `requirePushed` (default: on when the project has an `origin` remote, T14776) the local
 * default branch no longer counts: work merged only into a never-pushed local main is not saved.
 * A project with no remote keeps the local-integration rule, since nothing can be pushed.
 *
 * @param path - Checkout root.
 * @param defaultBranch - The project's default branch; resolved as in
 *   {@link DisposeWorktreeOptions.defaultBranch} when omitted.
 * @param opts - `requirePushed`: only a remote-tracking ref preserves a commit.
 * @returns Why its commits are not preserved, or `null`.
 * @task T13924
 * @task T14776
 */
export function unpreservedCommits(
  path: string,
  defaultBranch?: string,
  opts: { requirePushed?: boolean } = {},
): string | null {
  return runGitSteps(path, commitProof(defaultBranch, opts));
}

/** {@link unpreservedCommits}, written over its git reads (T15084). */
function* commitProof(
  defaultBranch: string | undefined,
  opts: { requirePushed?: boolean },
): GitSteps<string | null> {
  if ((yield ['rev-parse', '--git-dir']) === null) return GIT_CANNOT_READ;
  if ((yield ['rev-parse', '--verify', '-q', 'HEAD']) === null) return null; // unborn
  const hasOrigin = (yield ['remote', 'get-url', 'origin']) !== null;
  const requirePushed = (opts.requirePushed ?? hasOrigin) && hasOrigin;
  const base = requirePushed ? null : yield* localDefaultBranch(defaultBranch);
  const out = yield ['rev-list', '--count', 'HEAD', '--not', '--remotes', ...(base ? [base] : [])];
  const count = out === null ? Number.NaN : Number.parseInt(out.trim(), 10);
  if (Number.isNaN(count)) return GIT_CANNOT_COUNT;
  if (count === 0) return null;
  return requirePushed
    ? `${count} commit(s) not pushed to a remote (a local main does not count; run "cleo worktree publish")`
    : `${count} commit(s) on no remote and not on the default branch`;
}

/** At most this many checkouts are read at once by {@link readWorktreeProofReads}. */
const MAX_PROOF_READ_CONCURRENCY = 8;

/**
 * Read the git answers of several checkouts' disposal proofs concurrently
 * (T15084), at most `concurrency` checkouts at a time: each one's status read,
 * its pnpm store walk (the same walk, over non-blocking reads) and its commit
 * proof ({@link unpreservedCommits}, the same proof, over non-blocking git calls). Pass each result as `proofReads` to that
 * checkout's `disposeWorktree({ dryRun: true })`, which then judges it
 * exactly as it judges its own reads. Nothing is kept between calls: every
 * listing reads afresh, and only a dry run accepts the reads.
 *
 * @param paths - Checkout roots.
 * @param opts - The commit proof's options (as {@link unpreservedCommits}) and the parallelism bound.
 * @returns Each checkout's reads, keyed by its path.
 * @task T15084
 */
export async function readWorktreeProofReads(
  paths: readonly string[],
  opts: { defaultBranch?: string; requirePushed?: boolean; concurrency?: number } = {},
): Promise<Map<string, WorktreeProofReads>> {
  const out = new Map<string, WorktreeProofReads>();
  const queue = [...new Set(paths)];
  const limit = Math.max(
    1,
    Math.min(opts.concurrency ?? MAX_PROOF_READ_CONCURRENCY, availableParallelism(), queue.length),
  );
  const commitOpts = opts.requirePushed !== undefined ? { requirePushed: opts.requirePushed } : {};
  const commitProofOpts = {
    ...(opts.defaultBranch !== undefined ? { defaultBranch: opts.defaultBranch } : {}),
    ...commitOpts,
  };
  const worker = async (): Promise<void> => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const [status, pnpmStore, commits] = await Promise.all([
        gitAsync(path, STATUS_ARGS),
        readPnpmStoreProvisioning(path),
        runGitStepsAsync(path, commitProof(opts.defaultBranch, commitOpts)),
      ]);
      out.set(path, {
        status,
        pnpmStore,
        unpreservedCommits: commits,
        commitProof: commitProofOpts,
      });
    }
  };
  await Promise.all(Array.from({ length: queue.length === 0 ? 0 : limit }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Archive
// ---------------------------------------------------------------------------

/** Paths `git add -f` must capture: ignored content bar `node_modules`, build output and CLEO's pnpm provisioning. */
function archivableIgnored(
  checkout: string,
  entries: readonly StatusEntry[],
  provisioning: (rel: string) => boolean,
  outputPaths: readonly string[],
): string[] {
  return entries
    .filter((e) => e.code === '!!')
    .map((e) => e.rel)
    .filter(
      (rel) =>
        !rel.split('/').includes('node_modules') &&
        !isRegenerable(rel, outputPaths) &&
        !isToolOutput(checkout, rel) &&
        rel !== AUDIT_SECRET &&
        !provisioning(rel),
    );
}

/**
 * The untracked entries that are CLEO's pnpm provisioning (files in a real
 * `.pnpm-store/`, the generated `.npmrc`), which the archive leaves out
 * (T14554). Only `??` entries count, each named on its own: a tracked file,
 * modified or not, is never one, so its changes are always archived even when
 * it sits in the store beside an untracked sibling. Ignored provisioning is
 * dropped by {@link archivableIgnored}.
 */
function untrackedProvisioning(
  entries: readonly StatusEntry[],
  provisioning: (rel: string) => boolean,
): string[] {
  return entries.filter((e) => e.code === '??' && provisioning(e.rel)).map((e) => e.rel);
}

/**
 * Archive everything a worktree holds before it is removed (T13924): an
 * archive commit whose parent is HEAD and whose tree is the checkout's
 * tracked, untracked and ignored content (bar `node_modules`, ignored
 * build output, and CLEO's own pnpm provisioning: a real `.pnpm-store/` and
 * the `.npmrc` provisioning wrote, unchanged; T14554), held by `refs/cleo/archive/<name>/<stamp>`, plus a binary patch from
 * HEAD and a JSON receipt under `<projectRoot>/.cleo/archive/worktrees/`. The
 * worktree's own index and files are not touched (a temporary index is used).
 *
 * @param worktreePath - Checkout to archive.
 * @param gitRoot - Repository the archive ref is written to.
 * @param projectRoot - Main checkout whose `.cleo/archive/worktrees/` holds the patch and receipt.
 * @param meta - Owning task and disposal reason, recorded on the receipt.
 * @returns The verified receipt, or why the archive could not be written.
 * @task T13924
 */
export function archiveWorktree(
  worktreePath: string,
  gitRoot: string,
  projectRoot: string,
  meta: { taskId: string | null; reason: string },
): WorktreeArchiveReceipt | { error: string } {
  const entries = statusEntries(worktreePath);
  if (entries === null) return { error: 'git status failed' };
  const branch = currentBranch(worktreePath);
  if (branch === undefined) return { error: 'git cannot read the checked-out branch' };
  const headOut = git(worktreePath, ['rev-parse', '--verify', '-q', 'HEAD']);
  const head = headOut === null ? null : headOut.trim();
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const name = (meta.taskId ?? basename(worktreePath)).replace(/[^A-Za-z0-9._-]/g, '_');
  const scratch = mkdtempSync(join(tmpdir(), 'cleo-worktree-archive-'));
  try {
    const env = gitEnv({
      GIT_INDEX_FILE: join(scratch, 'index'),
      GIT_AUTHOR_NAME: process.env['GIT_AUTHOR_NAME'] ?? 'CLEO archive',
      GIT_AUTHOR_EMAIL: process.env['GIT_AUTHOR_EMAIL'] ?? 'archive@cleo.invalid',
      GIT_COMMITTER_NAME: process.env['GIT_COMMITTER_NAME'] ?? 'CLEO archive',
      GIT_COMMITTER_EMAIL: process.env['GIT_COMMITTER_EMAIL'] ?? 'archive@cleo.invalid',
    });
    if (head !== null && git(worktreePath, ['read-tree', head], env) === null) {
      return { error: 'git read-tree failed' };
    }
    const noNodeModules = [':(exclude,glob)**/node_modules', ':(exclude,glob)**/node_modules/**'];
    const noSecret = ':(exclude,glob)**/.audit-secret*';
    if (git(worktreePath, ['add', '-A', '--', '.', ...noNodeModules, noSecret], env) === null) {
      return { error: 'git add -A failed' };
    }
    // Drop exactly the untracked provisioning entries from the temporary
    // index; tracked paths (changed or not) stay as `add -A` staged them.
    const provisioning = pnpmProvisioningProbe(worktreePath);
    const generated = untrackedProvisioning(entries, provisioning);
    const literal = { ...env, GIT_LITERAL_PATHSPECS: '1' };
    for (let i = 0; i < generated.length; i += 200) {
      const batch = ['rm', '--cached', '-q', '--', ...generated.slice(i, i + 200)];
      if (git(worktreePath, batch, literal) === null) {
        return { error: 'git rm --cached of pnpm provisioning failed' };
      }
    }
    const ignored = archivableIgnored(
      worktreePath,
      entries,
      provisioning,
      declaredOutputPaths(projectRoot).globs,
    );
    for (let i = 0; i < ignored.length; i += 200) {
      const batch = ['add', '-f', '--', ...ignored.slice(i, i + 200), noSecret];
      if (git(worktreePath, batch, env) === null) {
        return { error: 'git add -f of ignored content failed' };
      }
    }
    const tree = git(worktreePath, ['write-tree'], env)?.trim();
    if (!tree) return { error: 'git write-tree failed' };
    const message = `cleo archive of ${worktreePath} (${meta.reason})`;
    const parents = head === null ? [] : ['-p', head];
    const sha = git(worktreePath, ['commit-tree', tree, ...parents, '-m', message], env)?.trim();
    if (!sha) return { error: 'git commit-tree failed' };
    const archiveRef = `refs/cleo/archive/${name}/${stamp}`;
    if (git(gitRoot, ['update-ref', archiveRef, sha]) === null) {
      return { error: 'git update-ref failed' };
    }
    if (git(gitRoot, ['rev-parse', '--verify', '-q', `${archiveRef}^{commit}`])?.trim() !== sha) {
      return { error: `${archiveRef} does not resolve to the archive commit` };
    }
    const from = head ?? git(gitRoot, ['hash-object', '-t', 'tree', '/dev/null'])?.trim();
    const patch = from ? git(gitRoot, ['diff', '--binary', from, sha]) : null;
    if (patch === null) return { error: 'git diff of the archive failed' };
    const dir = join(projectRoot, '.cleo', 'archive', 'worktrees');
    mkdirSync(dir, { recursive: true });
    const patchPath = join(dir, `${name}-${stamp}.patch`);
    const receiptPath = join(dir, `${name}-${stamp}.json`);
    writeFileSync(patchPath, patch);
    const receipt: WorktreeArchiveReceipt = {
      worktreePath,
      taskId: meta.taskId,
      reason: meta.reason,
      branch,
      head,
      archiveRef,
      archiveSha: sha,
      patchPath,
      receiptPath,
      createdAt,
      ...(existsSync(join(worktreePath, AUDIT_SECRET)) ? { omitted: [AUDIT_SECRET] } : {}),
      restore: `git worktree add <dir> ${sha}`,
    };
    writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    if (readFileSync(patchPath).length !== Buffer.byteLength(patch)) {
      return { error: 'the patch did not write completely' };
    }
    return receipt;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/** The repository root and main checkout a worktree belongs to, or `null`. */
function repositoryOf(worktreePath: string): { gitRoot: string; mainCheckout: string } | null {
  const common = git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common === null) return null;
  const mainCheckout = dirname(common.trim());
  return { gitRoot: mainCheckout, mainCheckout };
}

/**
 * Move this process out of `dir` before it is deleted (T12671): a process
 * whose cwd no longer exists fails every later resolution from it.
 */
function leaveDirectory(dir: string, to: string): void {
  let cwd: string;
  let target: string;
  try {
    cwd = realpathSync(process.cwd()); // CWD-OK: the process's own cwd is the subject
    target = realpathSync(dir);
  } catch {
    return;
  }
  const rel = relative(target, cwd);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) process.chdir(to);
}

/** Unlock and delete a checkout and its registration; whether the directory is gone. */
function removeCheckout(gitRoot: string, worktreePath: string): boolean {
  leaveDirectory(worktreePath, gitRoot);
  git(gitRoot, ['worktree', 'unlock', worktreePath]);
  try {
    // Forced: the proof (or the archive) has already covered everything inside.
    napiDestroyWorktree({ repoRoot: gitRoot, worktreePath, force: true });
  } catch {
    // verified below
  }
  // T11033: the binding can report success while untracked directories survive.
  if (existsSync(worktreePath)) {
    try {
      napiRemoveDir({ path: worktreePath });
    } catch {
      rmSync(worktreePath, { recursive: true, force: true });
    }
  }
  git(gitRoot, ['worktree', 'prune']);
  return !existsSync(worktreePath);
}

/**
 * Dispose of a worktree with per-item proof that nothing is lost (T13924).
 * See the module comment for the proof; this is the only function that
 * deletes a worktree.
 *
 * @param opts - The worktree, its task, the reason and the overrides.
 * @returns Whether it was removed, or why it was kept, and any archive written.
 * @task T13924
 */
export function disposeWorktree(opts: DisposeWorktreeOptions): DisposeWorktreeResult {
  return disposeChecked(opts, true);
}

/**
 * {@link disposeWorktree}; `releaseLock` false leaves the task lock to a
 * caller that releases it with its own token ({@link disposeOwnedWorktree}).
 */
function disposeChecked(opts: DisposeWorktreeOptions, releaseLock: boolean): DisposeWorktreeResult {
  const { worktreePath } = opts;
  const keep = (keptReason: string, extra: Partial<DisposeWorktreeResult> = {}) => ({
    worktreePath,
    removed: false,
    keptReason,
    ...extra,
  });
  if (!existsSync(worktreePath)) return { worktreePath, removed: true };
  const repo = repositoryOf(worktreePath);
  const gitRoot = opts.gitRoot ?? repo?.gitRoot;
  const projectRoot = opts.projectRoot ?? repo?.mainCheckout;
  if (gitRoot === undefined || projectRoot === undefined) {
    return keep(`not proven: ${GIT_CANNOT_READ}`, {
      unpreserved: GIT_CANNOT_READ,
      indeterminate: true,
    });
  }

  const kept = guardWorktreeDisposal(worktreePath, {
    taskId: opts.taskId,
    reason: opts.reason,
    gitRoot,
    projectRoot,
    evidence: opts.evidence,
    dryRun: opts.dryRun,
    dependentsScan: opts.dependentsScan,
  });
  if (kept !== null) return keep(describeDisposalBlockers(worktreePath, kept), { kept });

  if (opts.inUse) {
    let inUse: string | null;
    try {
      inUse = opts.inUse();
    } catch {
      return keep('in use: the in-use probe failed', { indeterminate: true });
    }
    if (inUse !== null) return keep(`in use: ${inUse}`);
  }

  const declared =
    opts.exemptRegenerable === true ? declaredOutputPaths(projectRoot) : { globs: [], refused: [] };
  // T15084: a listing's reads made ahead, honoured only by a dry run.
  const reads = opts.dryRun === true ? opts.proofReads : undefined;
  const regenerable: string[] = [];
  const logs: string[] = [];
  const unpreserved =
    unprovenContent(worktreePath, projectRoot, {
      exemptRegenerable: opts.exemptRegenerable,
      regenerable,
      ...(opts.exemptRegenerable === true ? { logs } : {}),
      outputPaths: declared.globs,
      ...(opts.ingestedReportDigests ? { ingestedReports: opts.ingestedReportDigests } : {}),
      ...(reads ? { status: reads.status, pnpmStore: reads.pnpmStore } : {}),
    }) ??
    (reads &&
    reads.commitProof.defaultBranch === opts.defaultBranch &&
    reads.commitProof.requirePushed === opts.requirePushed
      ? reads.unpreservedCommits
      : unpreservedCommits(worktreePath, opts.defaultBranch, {
          ...(opts.requirePushed !== undefined ? { requirePushed: opts.requirePushed } : {}),
        }));
  if (unpreserved !== null && opts.force !== true) {
    // T14627: name any declaration that was refused, so its owner can fix it.
    const refused = declared.refused.map((r) => `${r.glob} (${r.reason})`).join('; ');
    const note = refused ? `; refused build.outputPaths: ${refused}` : '';
    return keep(`not proven preserved: ${unpreserved}${note}`, {
      unpreserved,
      ...(PROBE_FAILURES.has(unpreserved) ? { indeterminate: true } : {}),
    });
  }
  if (opts.dryRun === true || opts.probe === true) {
    return { worktreePath, removed: false, ...(unpreserved !== null ? { unpreserved } : {}) };
  }

  let archive: WorktreeArchiveReceipt | undefined;
  if (unpreserved !== null || opts.archive === true) {
    const written = archiveWorktree(worktreePath, gitRoot, projectRoot, {
      taskId: opts.taskId,
      reason: opts.reason,
    });
    if ('error' in written) {
      const failed = `archive failed (${written.error}); nothing removed`;
      return keep(failed, { failed, ...(unpreserved !== null ? { unpreserved } : {}) });
    }
    archive = written;
  }
  if (unpreserved === null) {
    const failedLog = mergeLogs(worktreePath, projectRoot, logs);
    if (failedLog !== null) {
      const failed = `could not copy ${failedLog} into the main checkout; nothing removed`;
      return keep(failed, { failed });
    }
  }

  if (!removeCheckout(gitRoot, worktreePath)) {
    const failed = `removal failed: ${worktreePath} is still on disk`;
    return keep(failed, {
      failed,
      ...(unpreserved !== null ? { unpreserved } : {}),
      ...(archive ? { archive } : {}),
    });
  }
  // T12506: a removed worktree's per-task lock guards nothing.
  if (releaseLock && opts.taskId !== null) {
    releaseWorktreeTaskLock(computeProjectHash(projectRoot), opts.taskId);
  }
  return {
    worktreePath,
    removed: true,
    ...(unpreserved !== null ? { unpreserved } : {}),
    ...(regenerable.length > 0 ? { regenerable } : {}),
    ...(unpreserved === null && logs.length > 0 ? { mergedLogs: logs } : {}),
    ...(archive ? { archive } : {}),
  };
}

/** Options for {@link disposeOwnedWorktree}. */
export interface DisposeOwnedWorktreeOptions {
  /** Project hash the task lock is keyed by. */
  projectHash: string;
  /** Task whose lock `lockToken` must hold. */
  taskId: string;
  /** The task's canonical worktree path; any other path is kept. */
  worktreePath: string;
  /** Branch the checkout must be on; a checkout on another branch is kept. */
  branch: string;
  /** Token of the caller's own lock acquisition. */
  lockToken: string;
  /** Why it is disposed (audit and archive receipt). */
  reason: string;
  /** Repository root; read from the worktree when omitted. */
  gitRoot?: string;
  /** Main checkout; the repository's main worktree when omitted. */
  projectRoot?: string;
  /** Archive unpreserved work, then remove (as {@link disposeWorktree}). */
  force?: boolean;
  /** Extra in-use probe, run under the lock right before the removal. */
  inUse?: () => string | null;
}

/** Outcome of {@link disposeOwnedWorktree}. */
export interface DisposeOwnedWorktreeResult {
  /** `removed`: the directory is gone. `kept`: it is untouched. */
  outcome: 'removed' | 'kept';
  /** Why it was kept, or how it went. */
  reason: string;
  /** Whether the caller's lock was released (only ever with its token, after a removal). */
  lockReleased: boolean;
  /** The engine's result, when the engine ran. */
  disposal?: DisposeWorktreeResult;
}

/**
 * Dispose of a worktree only while the caller still owns its task lock
 * (T14407). For a caller that created the worktree under the lock and must
 * now remove it (a failed provision or spawn).
 *
 * Under the lock's own mutex (an OS lock on an open descriptor, freed by the OS
 * if this process dies; T14491), held for the whole check and disposal, it checks that `lockToken` still
 * holds the lock, that `worktreePath` is the task's canonical path and that
 * the checkout there is on `branch`, then runs {@link disposeWorktree}'s proof
 * and removal, then releases the lock with `lockToken`. A concurrent re-spawn
 * cannot re-enter or reclaim the lock in between, so it never loses a
 * worktree it owns. Fails closed: any failed or unreadable lookup, token
 * mismatch or path mismatch keeps the worktree. The branch is not deleted.
 *
 * @param opts - Lock identity, exact path and branch, and disposal options.
 * @returns Whether it was removed or kept, why, and whether the lock was released.
 * @task T14407
 */
export function disposeOwnedWorktree(
  opts: DisposeOwnedWorktreeOptions,
): DisposeOwnedWorktreeResult {
  const kept = (reason: string, disposal?: DisposeWorktreeResult): DisposeOwnedWorktreeResult => ({
    outcome: 'kept',
    reason,
    lockReleased: false,
    ...(disposal ? { disposal } : {}),
  });
  let canonical: string;
  try {
    canonical = resolveTaskWorktreePath(opts.projectHash, opts.taskId);
  } catch (err) {
    return kept(`the task's worktree path could not be resolved (${String(err)})`);
  }
  if (resolve(opts.worktreePath) !== resolve(canonical)) {
    return kept(`${opts.worktreePath} is not the task's worktree path (${canonical})`);
  }
  const hold = withWorktreeTaskLockHeld(
    opts.projectHash,
    opts.taskId,
    opts.lockToken,
    (_record, releaseLock): DisposeOwnedWorktreeResult => {
      try {
        // Only ENOENT proves absence; EACCES and the like keep (T14407).
        try {
          lstatSync(opts.worktreePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            return kept(`${opts.worktreePath} could not be looked up (${String(err)})`);
          }
          return { outcome: 'removed', reason: 'already gone', lockReleased: releaseLock() };
        }
        const head = git(opts.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        if (head === null)
          return kept(`the branch checked out at ${opts.worktreePath} could not be read`);
        if (head.trim() !== opts.branch) {
          return kept(`${opts.worktreePath} is on '${head.trim()}', not '${opts.branch}'`);
        }
        const disposal = disposeChecked(
          {
            worktreePath: opts.worktreePath,
            ...(opts.gitRoot !== undefined ? { gitRoot: opts.gitRoot } : {}),
            ...(opts.projectRoot !== undefined ? { projectRoot: opts.projectRoot } : {}),
            taskId: opts.taskId,
            reason: opts.reason,
            ...(opts.force !== undefined ? { force: opts.force } : {}),
            ...(opts.inUse ? { inUse: opts.inUse } : {}),
          },
          false,
        );
        if (!disposal.removed) return kept(disposal.keptReason ?? 'not proven preserved', disposal);
        return { outcome: 'removed', reason: 'removed', lockReleased: releaseLock(), disposal };
      } catch (err) {
        return kept(`disposal failed (${err instanceof Error ? err.message : String(err)})`);
      }
    },
  );
  return hold.held ? hold.value : kept(`worktree kept: ${hold.reason}`);
}
