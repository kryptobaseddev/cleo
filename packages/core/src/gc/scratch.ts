/**
 * Agent scratch folders in `cleo gc --report` (T16368): what each large folder
 * in a harness's session scratchpads holds, what deleting it would really free,
 * whether someone still uses it, and which work exists only there.
 *
 * Read-only by design: nothing here deletes, signals, fetches or writes, and
 * no CLEO command removes these folders. A folder with no proof of its state is
 * `unknown`, never `dead`; a checkout that could not be read counts as holding
 * unsaved work; key files are named, never opened for their content.
 *
 * `du` counts a copy-on-write copy (`cp -c`) in full, so three figures stay
 * apart: what the file system frees now, what frees once every copy in the
 * folder is gone, and what a local snapshot or a file elsewhere still holds.
 *
 * @task T16368
 * @epic T15061
 */

import { execFile, spawn } from 'node:child_process';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { CheckResult } from '@cleocode/contracts/scaffold-diagnostics';
import { boundedExecOptions } from '@cleocode/paths';

/** Folders whose `du` size is below this are only counted in the totals. */
export const SCRATCH_REPORT_MIN_BYTES = 512 * 1024 * 1024;

/** A folder changed more recently than this is never called dead. */
export const SCRATCH_DEAD_AFTER_MS = 24 * 60 * 60 * 1000;

/** Wall-clock budget of the scratch lines in `cleo doctor`, in ms. */
const SCRATCH_DOCTOR_BUDGET_MS = 5_000;

/** The scratch line in `cleo doctor` is a warning from here on, or when the read is partial. */
export const SCRATCH_WARN_BYTES = 10 * 1024 * 1024 * 1024;

/** Largest folders `cleo doctor` names, one line each. */
const SCRATCH_DOCTOR_FOLDERS = 3;

/** Sizes of one folder, or of all of them together. `null`: this system cannot tell. */
export interface ScratchSizes {
  /** Blocks as `du` counts them: every copy-on-write copy in full. */
  readonly duBytes: number;
  /** What the file system frees at once when the folder is deleted. */
  readonly freesNow: number | null;
  /** Shared between copies inside the folder: frees when all of them are gone. */
  readonly sharedHere: number | null;
  /** Held by a local snapshot or by a file elsewhere; the file system does not say which. */
  readonly heldElsewhere: number | null;
}

/** Files of one kind found in a folder: how many, and the first few relative paths. */
export interface ScratchFiles {
  readonly count: number;
  readonly names: readonly string[];
}

/** One folder as the walk found it. */
export interface ScratchFolder extends ScratchSizes {
  readonly path: string;
  readonly files: number;
  /**
   * Newest change of any file or folder, epoch ms: content or status, whichever is
   * later, since a copy that keeps its old content time still gets a new status time.
   */
  readonly newestMs: number;
  /** True when the time ran out: every size is a lower bound. */
  readonly partial: boolean;
  /** Entries whose size could not be read. */
  readonly unreadable: number;
  /** Git checkouts inside (absolute paths). */
  readonly checkouts: readonly string[];
  /** Copies of CLEO stores of 1 MiB or more. */
  readonly stores: ScratchFiles & { readonly bytes: number };
  /** Files whose name says key, token or login. */
  readonly keyFiles: ScratchFiles;
}

/** Whether anyone still uses a folder, and why the report says so. */
export interface ScratchState {
  readonly state: 'live' | 'dead' | 'unknown';
  readonly reason: string;
}

/** Work that exists only in one checkout. */
export interface ScratchUnsaved {
  readonly checkout: string;
  /** Commits of HEAD, the branches, tags and other refs on no remote and on no ref of the project's main checkout. */
  readonly commits: number;
  readonly stashes: number;
  /** Uncommitted and untracked paths. */
  readonly files: number;
  /** Set when a probe failed or was not reached: treat the checkout as unsaved. */
  readonly unchecked?: string;
}

/** One reported folder. */
export interface ScratchEntry extends Omit<ScratchFolder, 'checkouts'>, ScratchState {
  /** The session folder it lies in. */
  readonly session: string;
  /** The first-level folder: usually one helper or one task. */
  readonly helper: string;
  /** Git checkouts inside. */
  readonly checkouts: number;
  /** Checkouts with work found nowhere else, and those not checked; `list` names every one. */
  readonly unsaved: {
    readonly count: number;
    readonly unchecked: number;
    readonly list: readonly ScratchUnsaved[];
  };
}

/** What {@link collectScratch} found. */
export interface ScratchReport {
  /** Large folders, largest `du` first. */
  readonly folders: readonly ScratchEntry[];
  /** Every folder reached, small ones included; shared blocks counted once. */
  readonly total: ScratchSizes;
  /** Local Time Machine snapshots that still hold data; `null` when they could not be read. */
  readonly snapshots: readonly string[] | null;
  readonly partial: boolean;
  /** Folders the time did not reach. */
  readonly notReached: number;
}

/**
 * The session scratchpads of Claude Code under one temp root:
 * `claude-<uid>/s/<session>/scratchpad` and
 * `claude-<uid>/<project>/<session>/scratchpad`.
 *
 * @param tempRoot - e.g. `/private/tmp`.
 * @param uid - The user whose scratchpads are read.
 * @returns Existing scratchpad directories.
 */
export function scratchpads(tempRoot: string, uid: number): string[] {
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(dir, e.name));
    } catch {
      return [];
    }
  };
  return list(join(tempRoot, `claude-${uid}`))
    .flatMap(list)
    .flatMap(list)
    .filter((dir) => basename(dir) === 'scratchpad');
}

/** Where harnesses put scratch folders on this system. */
export const tempRoots = (): string[] => [...new Set([tmpdir(), '/tmp'].map(canonical))]; // scratch-allowed: temp roots to report

/**
 * Whether a folder is in use. Only proof changes `unknown`: an open file or a
 * live claim means live; dead needs a complete listing with no process in the
 * folder, a complete read, a closed task of this project in its name with no live
 * claim, and a day without change.
 *
 * @param f - The evidence.
 * @returns The state and its reason.
 */
export function scratchState(f: {
  /** A command with an open file or working directory in the folder. */
  readonly openBy: string | null;
  /** False when the process listing failed or was incomplete. */
  readonly processesKnown: boolean;
  /** The task the folder is named after ({@link folderTaskId}), when the store has it. */
  readonly task: { readonly id: string; readonly status: string; readonly claimed: boolean } | null;
  readonly newestMs: number;
  /** True when the time ran out or an entry could not be read. */
  readonly incomplete: boolean;
  readonly now: number;
}): ScratchState {
  if (f.openBy !== null) return { state: 'live', reason: `${f.openBy} has a file open here` };
  if (f.task?.claimed) return { state: 'live', reason: `${f.task.id} has a live claim` };
  if (!f.processesKnown)
    return { state: 'unknown', reason: 'the list of open files could not be read' };
  if (f.task === null)
    return { state: 'unknown', reason: 'no open file; its maker or project is not recorded' };
  if (f.task.status !== 'done' && f.task.status !== 'cancelled')
    return { state: 'unknown', reason: `no open file, but ${f.task.id} is ${f.task.status}` };
  if (f.incomplete || f.newestMs === 0 || f.now - f.newestMs < SCRATCH_DEAD_AFTER_MS)
    return {
      state: 'unknown',
      reason: `no open file and ${f.task.id} is ${f.task.status}, but it changed in the last day or was not read in full`,
    };
  return {
    state: 'dead',
    reason: `no open file, ${f.task.id} is ${f.task.status}, no change for a day`,
  };
}

/**
 * The task of this project a scratch folder is named after (`t15236`,
 * `author-T15967`), or `null`. Another project has its own T1234, so the name counts
 * only where the path names this project: `claude-<uid>/<project>/<session>/scratchpad`,
 * not `claude-<uid>/s/<session>/scratchpad`. A bare number may be a PR, and a name with
 * two tasks proves nothing about either.
 *
 * @param path - The folder, directly below a scratchpad.
 * @param projectRoot - The current project, or `null` outside one.
 */
export function folderTaskId(path: string, projectRoot: string | null): string | null {
  if (projectRoot === null) return null;
  const project = basename(dirname(dirname(dirname(path))));
  if (project !== projectRoot.replace(/[^A-Za-z0-9]/g, '-')) return null;
  const ids = new Set(
    [...basename(path).matchAll(/(?<![a-z0-9])t(\d{4,6})(?!\d)/gi)].map((m) => `T${m[1]}`),
  );
  return ids.size === 1 ? ([...ids][0] ?? null) : null;
}

/**
 * Names of the local snapshots that hold data, from `tmutil listlocalsnapshots`.
 *
 * @param out - The command's output.
 * @returns Snapshot names; `(dataless)` ones hold no file data and are left out.
 */
export function parseSnapshots(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('com.apple.') && !l.endsWith('(dataless)'));
}

/**
 * The first command with an open file or working directory in each folder.
 *
 * @param out - `lsof -FpcnR` output.
 * @param folders - Canonical folder paths.
 * @param self - The reader's own pid: its child processes, such as the walk, are no users.
 * @returns Folder path to command (with pid).
 */
export function openFolders(
  out: string,
  folders: readonly string[],
  self: number = process.pid,
): Map<string, string> {
  const known = new Set(folders);
  const depths = [...new Set(folders.map((f) => f.split(sep).length))];
  const open = new Map<string, string>();
  let pid = '';
  let command = '';
  let own = false;
  for (const line of out.split('\n')) {
    if (line[0] === 'p') {
      pid = line.slice(1);
      own = false;
    } else if (line[0] === 'R') own = line.slice(1) === String(self);
    else if (line[0] === 'c') command = line.slice(1);
    else if (!own && line.startsWith(`n${sep}`)) {
      const parts = line.slice(1).split(sep);
      for (const depth of depths) {
        const folder = parts.slice(0, depth).join(sep);
        if (known.has(folder) && !open.has(folder)) open.set(folder, `${command} (pid ${pid})`);
      }
    }
  }
  return open;
}

/** Run a read-only command; never throws. `ok` is false on any exit but 0. */
function read(
  command: string,
  args: readonly string[],
  opts: { timeout: number; input?: string; env?: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string }> {
  if (opts.timeout <= 0) return Promise.resolve({ ok: false, stdout: '' });
  return new Promise((done) => {
    const child = execFile(
      command,
      args,
      boundedExecOptions({
        encoding: 'utf8' as const,
        timeout: Math.ceil(opts.timeout),
        maxBuffer: 256 * 1024 * 1024,
        env: opts.env ?? process.env,
      }),
      (err, stdout) => done({ ok: err === null, stdout }),
    );
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(opts.input ?? '');
  });
}

/**
 * Read from git with downloads off (a lookup in a partial clone would otherwise
 * fetch), without the index lock and without the checkout's own fsmonitor program.
 */
function readGit(
  dir: string,
  args: readonly string[],
  deadline: number,
  input?: string,
): Promise<{ ok: boolean; stdout: string }> {
  return read('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
    timeout: deadline - Date.now(),
    input,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      // A caller inside a git hook has these set; they would point every probe at its repository.
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_COMMON_DIR: undefined,
    },
  });
}

/**
 * What exists only in this checkout.
 *
 * @param checkout - The checkout.
 * @param mainCheckout - The checkout whose refs count as saved ({@link vouchingCheckout}), or `null`.
 * @param deadline - Epoch ms.
 * @returns The unsaved work, or `null` when everything is saved elsewhere.
 */
export async function unsavedWork(
  checkout: string,
  mainCheckout: string | null,
  deadline: number,
): Promise<ScratchUnsaved | null> {
  const git = (dir: string, args: readonly string[], input?: string) =>
    readGit(dir, args, deadline, input);
  const unchecked = (why: string): ScratchUnsaved => ({
    checkout,
    commits: 0,
    stashes: 0,
    files: 0,
    unchecked: why,
  });
  if (Date.now() >= deadline) return unchecked('not reached in time');
  const [status, stash, urls, top] = await Promise.all([
    // Spelled out: the user's git config may hide untracked files.
    git(checkout, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal']),
    git(checkout, ['stash', 'list', '--format=%H']),
    git(checkout, ['config', '--get-regexp', '^remote\\..*\\.url$']),
    git(checkout, ['rev-parse', '--show-toplevel']),
  ]);
  // A broken .git makes git look upward: the answer would be about another repository.
  if (!status.ok || !stash.ok || !top.ok || canonical(top.stdout.trim()) !== canonical(checkout))
    return unchecked('git could not read it');
  // A remote that is a folder on this machine keeps nothing safe by itself.
  const remotes = urls.stdout.split('\n').filter(Boolean);
  const offMachine =
    remotes.length > 0 &&
    remotes.every((l) => /^\S+ (?:[a-z+]+:\/\/|[^/\s]+:)/.test(l) && !/^\S+ file:/.test(l));
  const log = await git(checkout, [
    'rev-list',
    '--ignore-missing',
    'HEAD',
    // The stash is counted by itself; a remote's own refs are no work of this checkout.
    '--exclude=refs/stash',
    '--exclude=refs/remotes/*',
    '--glob=refs/*',
    ...(offMachine ? ['--not', '--remotes'] : []),
  ]);
  // No commit yet: HEAD does not resolve, and there is nothing to lose but files.
  const born = log.ok || (await git(checkout, ['rev-parse', '-q', '--verify', 'HEAD'])).ok;
  if (born && !log.ok) return unchecked('git could not list its commits');
  let commits = log.stdout.split('\n').filter(Boolean);
  if (commits.length > 0 && mainCheckout !== null) {
    const found = await git(mainCheckout, ['cat-file', '--batch-check'], `${commits.join('\n')}\n`);
    const present = found.stdout.split('\n').flatMap((l) => /^(\S+) commit /.exec(l)?.[1] ?? []);
    if (found.ok && present.length > 0) {
      // Being in the store is not enough: a linked worktree shares it, and git prunes a
      // commit no ref holds. `--all` would count the worktree's own HEAD; a glob does not.
      const loose = await git(
        mainCheckout,
        ['rev-list', '--stdin', '--not', '--glob=refs/*'],
        `${present.join('\n')}\n`,
      );
      if (loose.ok) {
        const unheld = new Set(loose.stdout.split('\n'));
        const held = new Set(present.filter((id) => !unheld.has(id)));
        commits = commits.filter((id) => !held.has(id));
      }
    }
  }
  const work: ScratchUnsaved = {
    checkout,
    commits: commits.length,
    stashes: stash.stdout.split('\n').filter(Boolean).length,
    files: status.stdout.split('\0').filter(Boolean).length,
  };
  return work.commits + work.stashes + work.files > 0 ? work : null;
}

/**
 * The checkout whose refs prove a commit is saved: the project's own, unless it or its
 * repository lies in a scratchpad itself. A scratch clone cannot vouch for its own work.
 *
 * @param projectRoot - The current project, or `null` outside one.
 * @param pads - Canonical scratchpad paths.
 * @param deadline - Epoch ms.
 */
export async function vouchingCheckout(
  projectRoot: string | null,
  pads: readonly string[],
  deadline: number,
): Promise<string | null> {
  if (projectRoot === null) return null;
  const common = await readGit(
    projectRoot,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    deadline,
  );
  if (!common.ok) return null;
  const inPad = (p: string) => pads.some((pad) => p === pad || p.startsWith(`${pad}${sep}`));
  const own = [projectRoot, common.stdout.trim()].map(canonical);
  return own.some(inPad) ? null : projectRoot;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** One line the walk prints: a folder, or the total of all of them. */
type WalkLine =
  | ScratchFolder
  | (ScratchSizes & { readonly total: true; readonly partial: boolean });

/** Result of {@link walkScratch}. */
export interface ScratchWalk {
  readonly folders: readonly ScratchFolder[];
  readonly total: ScratchSizes;
  readonly partial: boolean;
}

const NO_SIZES: ScratchSizes = { duBytes: 0, freesNow: 0, sharedHere: 0, heldElsewhere: 0 };

/** The folders added up, for a walk stopped before its total: shared blocks may count twice. */
function addUp(folders: readonly ScratchFolder[]): ScratchSizes {
  const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  return folders.reduce<ScratchSizes>(
    (sum, f) => ({
      duBytes: sum.duBytes + f.duBytes,
      freesNow: add(sum.freesNow, f.freesNow),
      sharedHere: add(sum.sharedHere, f.sharedHere),
      heldElsewhere: add(sum.heldElsewhere, f.heldElsewhere),
    }),
    NO_SIZES,
  );
}

/**
 * Size folders with the system `perl`: Node can read neither a file's private
 * size nor where its blocks lie. Only macOS answers both; elsewhere the three
 * finer figures are `null`.
 *
 * @param folders - Absolute folder paths.
 * @param walkUntil - Epoch ms; what was not finished by then is marked partial.
 * @param stopAt - Epoch ms at which the program is stopped; folders it printed are kept.
 * @returns The walk, or `null` when perl is missing or failed.
 */
export async function walkScratch(
  folders: readonly string[],
  walkUntil: number,
  stopAt: number,
): Promise<ScratchWalk | null> {
  if (stopAt <= Date.now()) return { folders: [], total: NO_SIZES, partial: true };
  const perl = process.platform === 'darwin' ? '/usr/bin/perl' : 'perl';
  const stdout = await new Promise<string | null>((done) => {
    const child = spawn(
      perl,
      ['-', String(walkUntil / 1000), process.platform === 'darwin' ? '1' : '0', ...folders],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: Math.max(1, Math.ceil(stopAt - Date.now())),
        killSignal: 'SIGKILL',
      },
    );
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stdin.on('error', () => undefined);
    child.on('error', () => done(null));
    child.on('close', (code) =>
      done(code === 0 || child.killed ? Buffer.concat(chunks).toString('utf8') : null),
    );
    child.stdin.end(WALK_PROGRAM);
  });
  if (stdout === null) return null;
  const found: ScratchFolder[] = [];
  let sum: { sizes: ScratchSizes; partial: boolean } | null = null;
  // A stopped walk may end in half a line.
  for (const line of stdout.split('\n').slice(0, -1)) {
    const row = JSON.parse(line) as WalkLine;
    if ('total' in row) {
      const { duBytes, freesNow, sharedHere, heldElsewhere, partial } = row;
      sum = { sizes: { duBytes, freesNow, sharedHere, heldElsewhere }, partial };
    } else found.push(row);
  }
  return sum === null
    ? { folders: found, total: addUp(found), partial: true }
    : { folders: found, total: sum.sizes, partial: sum.partial };
}

/** Options of {@link collectScratch}. */
export interface CollectScratchOptions {
  /** The current project's root, or `null` outside one. */
  readonly projectRoot: string | null;
  readonly deadline: number;
  readonly now: number;
  /** Scratchpads to read; default every Claude Code scratchpad of this user. */
  readonly pads?: readonly string[];
  /** Default {@link SCRATCH_REPORT_MIN_BYTES}. */
  readonly minBytes?: number;
}

/**
 * Read the scratch folders of agent sessions. Everything it starts ends by the
 * deadline: about two thirds of the time goes to the walk, the rest to the git probes.
 *
 * @param opts - See {@link CollectScratchOptions}.
 * @returns The report, or `null` when the folders could not be sized.
 */
export async function collectScratch(opts: CollectScratchOptions): Promise<ScratchReport | null> {
  const uid = process.getuid?.();
  const pads = (
    opts.pads ?? (uid === undefined ? [] : tempRoots().flatMap((r) => scratchpads(r, uid)))
  ).map(canonical);
  const candidates: { path: string; mtimeMs: number }[] = [];
  for (const pad of pads) {
    let names: string[] = [];
    try {
      names = readdirSync(pad);
    } catch {
      // gone, or not ours to read
    }
    for (const name of names) {
      const path = join(pad, name);
      try {
        const st = statSync(path);
        if (st.isDirectory() || st.size >= (opts.minBytes ?? SCRATCH_REPORT_MIN_BYTES))
          candidates.push({ path, mtimeMs: st.mtimeMs });
      } catch {
        // vanished, or a broken link
      }
    }
  }
  if (candidates.length === 0)
    return { folders: [], total: NO_SIZES, snapshots: [], partial: false, notReached: 0 };
  const paths = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).map((c) => c.path);
  const started = Date.now();
  const left = Math.max(0, opts.deadline - started);
  // The last sixth is for git: a probe that hangs must not use it up.
  const stopAt = started + (left * 5) / 6;
  const timeout = stopAt - started;
  const [walk, lsof, snapshots, vouching] = await Promise.all([
    walkScratch(paths, started + (left * 2) / 3, stopAt),
    read('lsof', ['-nP', '-w', '-R', '-FpcnR', ...(uid === undefined ? [] : ['-u', String(uid)])], {
      timeout,
    }),
    process.platform === 'darwin'
      ? read('tmutil', ['listlocalsnapshots', '/System/Volumes/Data'], { timeout })
      : { ok: true, stdout: '' },
    vouchingCheckout(opts.projectRoot, pads, stopAt),
  ]);
  if (walk === null) return null;
  const large = walk.folders
    .filter((f) => f.duBytes >= (opts.minBytes ?? SCRATCH_REPORT_MIN_BYTES))
    .sort((a, b) => b.duBytes - a.duBytes);
  // The path in a scratchpad's name is the resolved one.
  const projectRoot = opts.projectRoot === null ? null : canonical(opts.projectRoot);
  const tasks = await folderTasks(projectRoot, large, opts.now);
  const open = openFolders(
    lsof.stdout,
    large.map((f) => f.path),
  );
  const queue = large.flatMap((f) => f.checkouts);
  const unsaved = new Map<string, ScratchUnsaved>();
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const work = await unsavedWork(next, vouching, opts.deadline);
      if (work !== null) unsaved.set(next, work);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return {
    folders: large.map((f) => {
      const id = folderTaskId(f.path, projectRoot);
      const work = f.checkouts
        .flatMap((c) => unsaved.get(c) ?? [])
        .sort((a, b) => b.commits - a.commits);
      const unchecked = work.filter((w) => w.unchecked !== undefined).length;
      return {
        ...f,
        ...scratchState({
          openBy: open.get(f.path) ?? null,
          processesKnown: lsof.ok,
          task: (id === null ? undefined : tasks.get(id)) ?? null,
          newestMs: f.newestMs,
          incomplete: f.partial || f.unreadable > 0,
          now: opts.now,
        }),
        session: sessionOf(f.path),
        helper: basename(f.path),
        checkouts: f.checkouts.length,
        unsaved: { count: work.length - unchecked, unchecked, list: work },
      };
    }),
    total: walk.total,
    snapshots: snapshots.ok ? parseSnapshots(snapshots.stdout) : null,
    partial: walk.partial,
    notReached: paths.length - walk.folders.filter((f) => !f.partial || f.duBytes > 0).length,
  };
}

/** A size for people. */
export function formatSize(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${mib.toFixed(1)} MiB`;
}

/**
 * The scratch lines of `cleo doctor`: the total, then the folders that free most.
 * Each leads with what frees now; the `du` size is named as no free space.
 *
 * @param report - What {@link collectScratch} found; `null` when it could not size them.
 * @returns One check per line, none when there is no scratch folder.
 */
export function scratchChecks(report: ScratchReport | null): CheckResult[] {
  const more = 'cleo gc --report --budget-ms 300000';
  const line = (
    id: string,
    message: string,
    status: CheckResult['status'] = 'info',
    fix: string | null = null,
  ): CheckResult => ({ id, category: 'global', status, message, details: {}, fix });
  if (report === null)
    return [
      line(
        'agent_scratch',
        'Agent scratch: could not be sized (perl is missing or failed)',
        'warning',
      ),
    ];
  const { total, folders, notReached } = report;
  const partial = report.partial || notReached > 0;
  if (total.duBytes === 0 && !partial) return [];
  const frees = (s: ScratchSizes, atLeast: boolean): string =>
    s.freesNow === null
      ? 'what frees now is unknown on this system'
      : `frees now ${atLeast ? 'at least ' : ''}${formatSize(s.freesNow)}`;
  const du = (s: ScratchSizes, atLeast: boolean): string =>
    `${atLeast ? 'at least ' : ''}${formatSize(s.duBytes)} by du is not free space`;
  const unread = folders.reduce((n, f) => n + f.unreadable, 0);
  const notes = [
    ...(partial ? [`partial: time ran out, ${notReached} folders not reached`] : []),
    ...(unread > 0 ? [`${unread} entries could not be read`] : []),
  ];
  // What was not reached may be the large part, so a partial read is never "ok".
  // Where the system cannot tell what frees now, the du size decides.
  const look = partial || (total.freesNow ?? total.duBytes) >= SCRATCH_WARN_BYTES;
  return [
    line(
      'agent_scratch',
      [`Agent scratch: ${frees(total, partial)}`, du(total, partial), ...notes].join('; '),
      look ? 'warning' : 'info',
      look ? more : null,
    ),
    ...[...folders]
      .sort((a, b) => (b.freesNow ?? b.duBytes) - (a.freesNow ?? a.duBytes))
      .slice(0, SCRATCH_DOCTOR_FOLDERS)
      .map((f, i) =>
        line(
          `agent_scratch_${i + 1}`,
          `${f.path}: ${frees(f, f.partial)}; ${du(f, f.partial)}; ${f.state}: ${f.reason}`,
        ),
      ),
  ];
}

/**
 * Read the agent scratch folders for `cleo doctor`, within a few seconds.
 *
 * @param projectRoot - The current project's root.
 * @returns See {@link scratchChecks}.
 * @task T16368
 */
export async function checkAgentScratch(projectRoot: string): Promise<CheckResult[]> {
  const now = Date.now();
  return scratchChecks(
    await collectScratch({ projectRoot, deadline: now + SCRATCH_DOCTOR_BUDGET_MS, now }),
  );
}

/** `<session>` of `.../<session>/scratchpad/<helper>`. */
function sessionOf(path: string): string {
  return basename(dirname(dirname(path)));
}

/** The tasks the folder names carry, as far as this project's store has them. */
async function folderTasks(
  projectRoot: string | null,
  folders: readonly ScratchFolder[],
  now: number,
): Promise<Map<string, { id: string; status: string; claimed: boolean }>> {
  const ids = [...new Set(folders.flatMap((f) => folderTaskId(f.path, projectRoot) ?? []))];
  const found = new Map<string, { id: string; status: string; claimed: boolean }>();
  if (projectRoot === null || ids.length === 0) return found;
  try {
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const { isLiveClaim } = await import('../store/task-claim.js');
    const accessor = await getTaskAccessor(projectRoot);
    for (const t of await accessor.loadTasks(ids))
      found.set(t.id, {
        id: t.id,
        status: t.status,
        claimed: isLiveClaim(t.claim, new Date(now).toISOString()),
      });
  } catch {
    // no readable store: the folders stay unknown
  }
  return found;
}

/** The walk (see {@link walkScratch}): prints one JSON line per folder, then the total. */
const WALK_PROGRAM = String.raw`
use strict; use warnings; use JSON::PP; use Fcntl; use Time::HiRes 'time';
$| = 1;
my ($end, $apfs, @roots) = @ARGV;
my $sources = qr/\.(?:[cm]?[jt]sx?|md|rs|map|py|go|sql|css|svelte|html|snap|tmpl|ya?ml|cant|sh|txt|log|patch|diff|tgz|gz|br|node|jsonl)$/i;
my $keys = qr/credential|secret|oauth|password|\.(?:pem|key|p12|pfx)$|^id_(?:rsa|dsa|ecdsa|ed25519)|^\.(?:npmrc|netrc|pgpass)$|^global-salt$|^\.env(?:$|\.)|^(?:login|auth)\.json$|vault.*\.json$|^nexus-device\.json$|tokens?(?:\.json)?$|-key$/i;
my $sure = qr/^(?:secrets?|credentials?|tokens?)\.(?:ya?ml|txt|json|toml)$|^hosts\.yml$/i;
my $attrs = pack('SSLLLLL', 5, 0, 0, 0, 0, 0, 8);
my $json = JSON::PP->new->ascii;
sub text { my $t = shift; utf8::decode($t); return $t; }
sub private_size { # getattrlist(ATTR_CMNEXT_PRIVATESIZE): what deleting this file frees now
  my $path = "$_[0]"; my $buf = "\0" x 64;
  return undef if syscall(220, $path, $attrs, $buf, 64, 0x21) != 0;
  return unpack('x4 q', $buf);
}
sub extents { # fcntl(F_LOG2PHYS_EXT): where the file's data lies on the disk
  my ($path, $size, $out) = @_;
  sysopen(my $fh, $path, O_RDONLY | O_NONBLOCK) or return 0;
  for (my $o = 0; $o < $size;) {
    my $b = pack('Lqq', 0, $size - $o, $o);
    if (!defined fcntl($fh, 65, $b)) { $o += 1 << 20; next; }
    my (undef, $len, $at) = unpack('Lqq', $b);
    last if $len <= 0;
    push @$out, [$at, $at + int(($len + 4095) / 4096) * 4096] if $at >= 0;
    $o += $len;
  }
  return 1;
}
sub distinct { # bytes covered at least once, and at least twice
  my ($once, $twice, $to, $done) = (0, 0, -1, -1);
  for my $x (sort { $a->[0] <=> $b->[0] } @{$_[0]}) {
    my ($s, $t) = @$x;
    if ($s < $to) {
      my $f = $s > $done ? $s : $done; my $g = $t < $to ? $t : $to;
      if ($g > $f) { $twice += $g - $f; $done = $g; }
    }
    if ($t > $to) { $once += $t - ($s > $to ? $s : $to); $to = $t; }
  }
  return ($once, $twice);
}
sub linked { # a hard-linked file frees only when every one of its links was seen
  my ($r, $links) = @_;
  for my $l (values %$links) { $r->{$l->[0] >= $l->[1] ? 'now' : 'linked'} += $l->[2]; }
}
sub sums {
  my ($r) = @_; my ($once, $twice) = distinct($r->{ext});
  my $else = $once - $r->{part} - $twice;
  return (freesNow => $apfs ? $r->{now} : undef, sharedHere => $apfs ? $twice : undef,
    heldElsewhere => $apfs ? ($else > 0 ? $else : 0) + $r->{linked} : undef);
}
my %total = (now => 0, part => 0, linked => 0, ext => []); my %every; my ($du, $cut) = (0, 0);
for my $root (@roots) {
  my %r = (now => 0, part => 0, linked => 0, ext => [], du => 0, newest => 0, unread => 0);
  my (@git, @store, @key, %links); my ($files, $keyCount, $storeCount, $storeBytes, $partial) = (0, 0, 0, 0, 0);
  my @todo = ([$root, 1]);
  while (my $next = pop @todo) {
    if (time > $end) { $partial = 1; last; }
    my ($path, $look) = @$next;
    my @s = lstat($path); if (!@s) { $r{unread}++; next; }
    for my $t (@s[9, 10]) { $r{newest} = $t if $t > $r{newest}; }
    my $bytes = $s[12] * 512; my ($name) = $path =~ m{([^/]*)$};
    if (-d _) {
      $r{du} += $bytes; $r{now} += $bytes;
      opendir(my $dh, $path) or do { $r{unread}++; next; };
      my $deeper = $look && $name ne 'node_modules' && $name ne '.git' && $name ne '.pnpm-store' && $name ne 'Caches';
      for my $e (readdir $dh) {
        next if $e eq '.' || $e eq '..';
        push @git, $path if $look && $e eq '.git' && $name ne '.git';
        push @todo, ["$path/$e", $deeper];
      }
      next;
    }
    next unless -f _;
    if ($s[3] > 1) {
      my $id = "$s[0]:$s[1]"; $every{$id} ||= [0, $s[3], $bytes]; $every{$id}[0]++;
      $links{$id} ||= [0, $s[3], $bytes]; next if $links{$id}[0]++;
    }
    $files++; $r{du} += $bytes;
    if ($look && $name =~ /^(?:cleo|tasks|brain)[^\/]*\.db/ && $name !~ /-(?:wal|shm|journal)$/ && $s[7] >= 1 << 20) {
      $storeCount++; $storeBytes += $bytes; push @store, text(substr($path, length($root) + 1) || $name) if @store < 5;
    }
    if ($look && ($name =~ $sure || ($name =~ $keys && $name !~ $sources && $name !~ /\.example$/))) {
      $keyCount++; push @key, text(substr($path, length($root) + 1) || $name) if @key < 5;
    }
    next if !$apfs || $bytes == 0 || $s[3] > 1;
    my $p = private_size($path);
    if (!defined $p) { $r{unread}++; next; }
    if ($p >= $bytes) { $r{now} += $bytes; next; }
    $r{now} += $p; $r{part} += $p; extents($path, $s[7], $r{ext}) or $r{unread}++;
  }
  $total{$_} += $r{$_} for qw(now part); push @{$total{ext}}, @{$r{ext}};
  linked(\%r, \%links);
  print $json->encode({ path => text($root), duBytes => $r{du}, sums(\%r), files => $files, newestMs => int($r{newest} * 1000),
    partial => $partial ? JSON::PP::true : JSON::PP::false, unreadable => $r{unread}, checkouts => [map { text($_) } @git],
    stores => { count => $storeCount, bytes => $storeBytes, names => \@store }, keyFiles => { count => $keyCount, names => \@key } }), "\n";
  $du += $r{du}; $cut ||= $partial;
}
linked(\%total, \%every);
print $json->encode({ total => JSON::PP::true, duBytes => $du, sums(\%total), partial => $cut ? JSON::PP::true : JSON::PP::false }), "\n";
`;
