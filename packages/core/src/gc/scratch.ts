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
import { boundedExecOptions } from '@cleocode/paths';

/** Folders whose `du` size is below this are only counted in the totals. */
export const SCRATCH_REPORT_MIN_BYTES = 512 * 1024 * 1024;

/** A folder changed more recently than this is never called dead. */
export const SCRATCH_DEAD_AFTER_MS = 24 * 60 * 60 * 1000;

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
  /** Newest file change, epoch ms; 0 when no file was seen. */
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

/** Unsaved checkouts listed per folder; the rest are counted. */
const SHOWN_UNSAVED = 10;

/** Whether anyone still uses a folder, and why the report says so. */
export interface ScratchState {
  readonly state: 'live' | 'dead' | 'unknown';
  readonly reason: string;
}

/** Work that exists only in one checkout. */
export interface ScratchUnsaved {
  readonly checkout: string;
  /** Commits on no remote and not in the project's main checkout. */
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
  /** Checkouts with work found nowhere else; `shown` lists the first of them and of the unchecked. */
  readonly unsaved: {
    readonly count: number;
    readonly unchecked: number;
    readonly shown: readonly ScratchUnsaved[];
  };
}

/** What {@link collectScratch} found. */
export interface ScratchReport {
  /** Large folders, largest `du` first. */
  readonly folders: readonly ScratchEntry[];
  /** Every folder reached, small ones included; shared blocks counted once. */
  readonly total: ScratchSizes;
  /** Local Time Machine snapshots that still hold data. */
  readonly snapshots: readonly string[];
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

/**
 * Whether a folder is in use. Only proof changes `unknown`: an open file or a
 * live claim means live; dead needs a complete listing with no process in the
 * folder, a closed task in its name with no live claim, and a day without change.
 *
 * @param f - The evidence.
 * @returns The state and its reason.
 */
export function scratchState(f: {
  /** A command with an open file or working directory in the folder. */
  readonly openBy: string | null;
  /** False when the process listing failed or was incomplete. */
  readonly processesKnown: boolean;
  /** The task named by the folder, when the store has it. */
  readonly task: { readonly id: string; readonly status: string; readonly claimed: boolean } | null;
  readonly newestMs: number;
  readonly partial: boolean;
  readonly now: number;
}): ScratchState {
  if (f.openBy !== null) return { state: 'live', reason: `${f.openBy} has a file open here` };
  if (f.task?.claimed) return { state: 'live', reason: `${f.task.id} has a live claim` };
  if (!f.processesKnown)
    return { state: 'unknown', reason: 'the list of open files could not be read' };
  if (f.task === null)
    return { state: 'unknown', reason: 'no open file; its maker is not recorded' };
  if (f.task.status !== 'done' && f.task.status !== 'cancelled')
    return { state: 'unknown', reason: `no open file, but ${f.task.id} is ${f.task.status}` };
  if (f.partial || f.newestMs === 0 || f.now - f.newestMs < SCRATCH_DEAD_AFTER_MS)
    return {
      state: 'unknown',
      reason: `no open file and ${f.task.id} is ${f.task.status}, but it changed in the last day or was not read in full`,
    };
  return {
    state: 'dead',
    reason: `no open file, ${f.task.id} is ${f.task.status}, no change for a day`,
  };
}

/** The task id a folder name carries (`t15236`, `author-T15967`), or `null`. A bare number may be a PR. */
export function scratchTaskId(name: string): string | null {
  const id = /(?:^|[^a-z0-9])t(\d{4,6})(?!\d)/i.exec(name)?.[1];
  return id === undefined ? null : `T${id}`;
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
 * @param out - `lsof -Fpcn` output.
 * @param folders - Canonical folder paths.
 * @returns Folder path to command (with pid).
 */
export function openFolders(out: string, folders: readonly string[]): Map<string, string> {
  const known = new Set(folders);
  const depths = [...new Set(folders.map((f) => f.split(sep).length))];
  const open = new Map<string, string>();
  let pid = '';
  let command = '';
  for (const line of out.split('\n')) {
    if (line[0] === 'p') pid = line.slice(1);
    else if (line[0] === 'c') command = line.slice(1);
    else if (line.startsWith(`n${sep}`)) {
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
 * What exists only in this checkout. Reads with downloads off (a lookup in a
 * partial clone would otherwise fetch), without the index lock and without the
 * checkout's own fsmonitor program.
 *
 * @param checkout - The checkout.
 * @param mainCheckout - The project's main checkout, or `null` outside a project.
 * @param deadline - Epoch ms.
 * @returns The unsaved work, or `null` when everything is saved elsewhere.
 */
export async function unsavedWork(
  checkout: string,
  mainCheckout: string | null,
  deadline: number,
): Promise<ScratchUnsaved | null> {
  const env = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    // A caller inside a git hook has these set; they would point every probe at its repository.
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined,
  };
  const git = (dir: string, args: readonly string[], input?: string) =>
    read('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
      timeout: deadline - Date.now(),
      input,
      env,
    });
  const unchecked = (why: string): ScratchUnsaved => ({
    checkout,
    commits: 0,
    stashes: 0,
    files: 0,
    unchecked: why,
  });
  if (Date.now() >= deadline) return unchecked('not reached in time');
  const [status, stash, urls, top] = await Promise.all([
    git(checkout, ['status', '--porcelain=v1', '-z', '--no-renames']),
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
    '--branches',
    ...(offMachine ? ['--not', '--remotes'] : []),
  ]);
  // No commit yet: HEAD does not resolve, and there is nothing to lose but files.
  const born = log.ok || (await git(checkout, ['rev-parse', '-q', '--verify', 'HEAD'])).ok;
  if (born && !log.ok) return unchecked('git could not list its commits');
  let commits = log.stdout.split('\n').filter(Boolean);
  if (commits.length > 0 && mainCheckout !== null) {
    const known = await git(mainCheckout, ['cat-file', '--batch-check'], `${commits.join('\n')}\n`);
    if (known.ok) commits = known.stdout.split('\n').filter((l) => l.endsWith(' missing'));
  }
  const work: ScratchUnsaved = {
    checkout,
    commits: commits.length,
    stashes: stash.stdout.split('\n').filter(Boolean).length,
    files: status.stdout.split('\0').filter(Boolean).length,
  };
  return work.commits + work.stashes + work.files > 0 ? work : null;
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

/**
 * Size folders with the system `perl`: Node can read neither a file's private
 * size nor where its blocks lie. Only macOS answers both; elsewhere the three
 * finer figures are `null`.
 *
 * @param folders - Absolute folder paths.
 * @param deadline - Epoch ms; what was not finished is marked partial.
 * @returns The walk, or `null` when perl is missing or failed.
 */
export async function walkScratch(
  folders: readonly string[],
  deadline: number,
): Promise<ScratchWalk | null> {
  const perl = process.platform === 'darwin' ? '/usr/bin/perl' : 'perl';
  const stdout = await new Promise<string | null>((done) => {
    const child = spawn(
      perl,
      [
        '-',
        String(Math.floor(deadline / 1000)),
        process.platform === 'darwin' ? '1' : '0',
        ...folders,
      ],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: Math.max(1, Math.ceil(deadline - Date.now() + 5_000)),
      },
    );
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stdin.on('error', () => undefined);
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? Buffer.concat(chunks).toString('utf8') : null));
    child.stdin.end(WALK_PROGRAM);
  });
  if (stdout === null) return null;
  const found: ScratchFolder[] = [];
  let sum: { sizes: ScratchSizes; partial: boolean } | null = null;
  for (const line of stdout.split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as WalkLine;
    if ('total' in row) {
      const { duBytes, freesNow, sharedHere, heldElsewhere, partial } = row;
      sum = { sizes: { duBytes, freesNow, sharedHere, heldElsewhere }, partial };
    } else found.push(row);
  }
  return sum === null ? null : { folders: found, total: sum.sizes, partial: sum.partial };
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
 * Read the scratch folders of agent sessions. Bounded: about two thirds of the
 * remaining time goes to the walk, the rest to the git probes.
 *
 * @param opts - See {@link CollectScratchOptions}.
 * @returns The report, or `null` when the folders could not be sized.
 */
export async function collectScratch(opts: CollectScratchOptions): Promise<ScratchReport | null> {
  const uid = process.getuid?.();
  const roots = [...new Set([tmpdir(), '/tmp'].map(canonical))]; // scratch-allowed: temp roots to report
  const pads = (
    opts.pads ?? (uid === undefined ? [] : roots.flatMap((r) => scratchpads(r, uid)))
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
  const none: ScratchSizes = { duBytes: 0, freesNow: 0, sharedHere: 0, heldElsewhere: 0 };
  if (candidates.length === 0)
    return { folders: [], total: none, snapshots: [], partial: false, notReached: 0 };
  const paths = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).map((c) => c.path);
  const left = Math.max(0, opts.deadline - Date.now());
  const walk = await walkScratch(paths, Date.now() + (left * 2) / 3);
  if (walk === null) return null;
  const large = walk.folders
    .filter((f) => f.duBytes >= (opts.minBytes ?? SCRATCH_REPORT_MIN_BYTES))
    .sort((a, b) => b.duBytes - a.duBytes);

  const [lsof, snapshots, tasks] = await Promise.all([
    read('lsof', ['-nP', '-w', '-Fpcn', ...(uid === undefined ? [] : ['-u', String(uid)])], {
      timeout: 10_000,
    }),
    process.platform === 'darwin'
      ? read('tmutil', ['listlocalsnapshots', '/System/Volumes/Data'], { timeout: 5_000 })
      : { ok: true, stdout: '' },
    folderTasks(opts.projectRoot, large, opts.now),
  ]);
  const open = openFolders(
    lsof.stdout,
    large.map((f) => f.path),
  );
  const queue = large.flatMap((f) => f.checkouts);
  const unsaved = new Map<string, ScratchUnsaved>();
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const work = await unsavedWork(next, opts.projectRoot, opts.deadline);
      if (work !== null) unsaved.set(next, work);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return {
    folders: large.map((f) => {
      const id = scratchTaskId(basename(f.path));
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
          partial: f.partial,
          now: opts.now,
        }),
        session: sessionOf(f.path),
        helper: basename(f.path),
        checkouts: f.checkouts.length,
        unsaved: { count: work.length - unchecked, unchecked, shown: work.slice(0, SHOWN_UNSAVED) },
      };
    }),
    total: walk.total,
    snapshots: parseSnapshots(snapshots.stdout),
    partial: walk.partial,
    notReached: walk.folders.filter((f) => f.partial && f.duBytes === 0).length,
  };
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
  const ids = [...new Set(folders.flatMap((f) => scratchTaskId(basename(f.path)) ?? []))];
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
use strict; use warnings; use JSON::PP; use Fcntl;
my ($end, $apfs, @roots) = @ARGV;
my $sources = qr/\.(?:[cm]?[jt]sx?|md|rs|map|py|go|sql|css|svelte|html|snap|tmpl|ya?ml|cant|sh|txt|log|patch|diff|tgz|gz|br|node|jsonl)$/i;
my $keys = qr/credential|secret|oauth|password|\.pem$|\.key$|^id_(?:rsa|ed25519)|^\.env(?:$|\.)|^(?:login|auth)\.json$|vault.*\.json$|^nexus-device\.json$|tokens?(?:\.json)?$|-key$/i;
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
    $files++; $r{du} += $bytes; $r{newest} = $s[9] if $s[9] > $r{newest};
    if ($look && $name =~ /^(?:cleo|tasks|brain)[^\/]*\.db/ && $name !~ /-(?:wal|shm|journal)$/ && $s[7] >= 1 << 20) {
      $storeCount++; $storeBytes += $bytes; push @store, text(substr($path, length($root) + 1) || $name) if @store < 5;
    }
    if ($look && $name =~ $keys && $name !~ $sources && $name !~ /\.example$/) {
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
  print $json->encode({ path => text($root), duBytes => $r{du}, sums(\%r), files => $files, newestMs => $r{newest} * 1000,
    partial => $partial ? JSON::PP::true : JSON::PP::false, unreadable => $r{unread}, checkouts => [map { text($_) } @git],
    stores => { count => $storeCount, bytes => $storeBytes, names => \@store }, keyFiles => { count => $keyCount, names => \@key } }), "\n";
  $du += $r{du}; $cut ||= $partial;
}
linked(\%total, \%every);
print $json->encode({ total => JSON::PP::true, duBytes => $du, sums(\%total), partial => $cut ? JSON::PP::true : JSON::PP::false }), "\n";
`;
