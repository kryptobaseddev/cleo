/**
 * Advisory module-load probe only. All enrollment decisions still run through
 * ownerEnrollmentStatus. Never use a briefing cache to authorize an operation.
 * @task T15469
 * @task T15470
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { atomicWrite } from '../store/atomic.js';
import { withLock } from '../store/lock.js';

const settings = '.cleo/owner-settings.json';
const git = ['--no-replace-objects'];
const maxBytes = 16 * 1024 * 1024;

function options(cwd: string) {
  return boundedExecOptions({
    cwd,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    encoding: 'utf8' as const,
  });
}

function cachePath(common: string, home: string): string {
  return join(
    home,
    'owner-history-v2',
    createHash('sha256').update(realpathSync(common)).digest('hex'),
  );
}

// One record per repository beside the owner's global store. A missing or damaged
// record inside an initialized directory requires full owner verification.
function readRecord(dir: string): string | undefined {
  const parent = lstatSync(dirname(dir), { throwIfNoEntry: false });
  if (!parent) return;
  if (!parent.isDirectory()) return 'seen';
  const state = lstatSync(dir, { throwIfNoEntry: false });
  if (!state) return;
  if (!state.isDirectory()) return 'seen';
  const path = join(dir, 'state');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size !== 64) return 'seen';
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 64 || stat.ino !== info.ino || stat.dev !== info.dev)
      return 'seen';
    const data = Buffer.alloc(65);
    if (readSync(fd, data, 0, data.length, 0) !== 64) return 'seen';
    const value = data.toString('utf8', 0, 64);
    return /^[0-9a-f]{64}$/.test(value) ? value : 'seen';
  } finally {
    closeSync(fd);
  }
}

// Serialize the short publication only. A late absence proof can never replace a hit.
async function recordHistory(dir: string, value: string): Promise<boolean> {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  if (!lstatSync(dirname(dir)).isDirectory()) return true;
  return withLock(dir, async () => {
    if (readRecord(dir) === 'seen') return true;
    await atomicWrite(join(dir, 'state'), value, { mode: 0o600 });
    return value === 'seen';
  });
}

/** Request full enrollment verification in every checkout sharing this Git directory. */
export async function rememberOwnerHistory(root: string, home: string): Promise<void> {
  try {
    const common = probe(root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ])?.trimEnd();
    if (common && isAbsolute(common)) await recordHistory(cachePath(common, home), 'seen');
  } catch {
    // A local anchor always triggers verification, even if the hint cannot be persisted.
  }
}

/** Any diagnostic, including an incomplete object inventory, invalidates the fast path. */
function probe(root: string, args: string[], input?: string): string | undefined {
  const result = spawnSync(
    'git',
    [...git, '--no-lazy-fetch', ...args],
    boundedExecOptions({
      ...options(root),
      input,
      maxBuffer: maxBytes,
      timeout: 2000,
    }),
  );
  if (result.error || result.status !== 0 || result.stderr) return undefined;
  return result.stdout;
}

/**
 * The proof covers ALL local commits, including unreachable ones. A ref or
 * reflog can only select from that superset. Invalidate on loose or packed
 * object changes, including repacks. Unsupported storage uses native Git.
 */
function inventory(common: string, objects: string): string | undefined {
  if (
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ||
    process.env.GIT_GRAFT_FILE ||
    process.env.GIT_SHALLOW_FILE ||
    existsSync(join(common, 'info', 'grafts')) ||
    existsSync(join(common, 'shallow')) ||
    existsSync(join(objects, 'info', 'alternates'))
  )
    return;
  const hash = createHash('sha256');
  const record = (path: string) => {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile()) return false;
    hash.update(JSON.stringify([path, String(stat.ino), String(stat.ctimeNs), String(stat.size)]));
    return true;
  };
  let remaining = 4096;
  for (const dir of readdirSync(objects).sort()) {
    if (dir !== 'pack' && !/^[a-f0-9]{2}$/.test(dir)) continue;
    const path = join(objects, dir);
    if (!lstatSync(path).isDirectory()) return;
    for (const name of readdirSync(path).sort()) {
      if (--remaining < 0 || name.endsWith('.promisor') || !record(join(path, name))) return;
    }
  }
  return hash.digest('hex');
}

/** An empty result is useful only when every commit was supplied to Git. */
function proveAbsent(root: string): boolean {
  const objects = probe(root, [
    'cat-file',
    '--batch-all-objects',
    '--unordered',
    '--buffer',
    '--batch-check=%(objecttype) %(objectname)',
  ]);
  if (!objects?.endsWith('\n')) return false;
  const commits: string[] = [];
  for (const line of objects.trimEnd().split('\n')) {
    if (!/^(commit|tag|tree|blob) (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(line)) return false;
    if (line.startsWith('commit ')) commits.push(line.slice(7));
  }
  return (
    commits.length > 0 &&
    probe(
      root,
      [
        'log',
        '--stdin',
        '--all',
        '--full-history',
        '--root',
        '-n',
        '1',
        '--format=%H',
        '--',
        settings,
      ],
      commits.join('\n') + '\n',
    ) === ''
  );
}

// The inventory stamp is a local performance hint (T15383). Independently
// check every ref (including tags and refs/stash) and linked HEAD on reuse.
// Batch the path checks so thousands of refs do not mean thousands of forks.
function tipQuery(root: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...git, '--no-lazy-fetch', ...args],
      {
        ...options(root),
        maxBuffer: maxBytes,
        timeout: 2000,
      },
      (err, out, diagnostic) => {
        if (err || diagnostic) reject(err ?? new Error('Incomplete Git tip read'));
        else resolve(out);
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

async function tipsClear(root: string, linked: boolean): Promise<boolean> {
  const raw = await tipQuery(
    root,
    linked
      ? [...(await import('@cleocode/worktree/worktree-locate.js')).WORKTREE_LIST_ARGS, '-z']
      : ['for-each-ref', '--format=%(objectname)'],
  );
  if (!raw.endsWith(linked ? '\0' : '\n')) return false;
  const ids = linked
    ? raw
        .split('\0')
        .filter((s) => s.startsWith('HEAD '))
        .map((s) => s.slice(5))
    : raw.trimEnd().split('\n');
  if (!ids.length || ids.some((id) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))) return false;
  const unique = [...new Set(ids)];
  // The stash commit's own tree excludes untracked files. Include both the
  // separate index snapshot and the optional untracked snapshot in this batch.
  if (!linked) unique.push('refs/stash^2', 'refs/stash^3');
  const size = Math.max(2048, Math.ceil(unique.length / 4));
  const checks: Promise<boolean>[] = [];
  for (let i = 0; i < unique.length; i += size) {
    const paths = unique.slice(i, i + size).map((id) => id + ':' + settings);
    checks.push(
      tipQuery(
        root,
        ['cat-file', '--buffer', '--batch-check=%(objecttype)'],
        paths.join('\n') + '\n',
      ).then((out) => out === paths.map((path) => path + ' missing\n').join('')),
    );
  }
  return (await Promise.all(checks)).every(Boolean);
}

/** A hit only requests full verification. Never cache the outcome of that verification. */
export async function hasOwnerHistory(root: string, home: string): Promise<boolean> {
  try {
    const location = probe(root, [
      'rev-parse',
      '--is-shallow-repository',
      '--path-format=absolute',
      '--git-common-dir',
      '--git-path',
      'objects',
      '--show-prefix',
    ]);
    const [shallow, common, objects, prefix, end, extra] = location?.split('\n') ?? [];
    if (common && isAbsolute(common) && end === '' && extra === undefined) {
      const dir = cachePath(common, home);
      const prior = readRecord(dir);
      if (prior === 'seen') return true;
      if (shallow === 'false' && objects && isAbsolute(objects) && prefix === '') {
        const stamp = inventory(common, objects);
        if (stamp && prior === stamp) {
          const checks = await Promise.all([tipsClear(root, false), tipsClear(root, true)]);
          if (
            checks.every(Boolean) &&
            inventory(common, objects) === stamp &&
            readRecord(dir) === stamp
          )
            return false;
        } else if (stamp && proveAbsent(root) && inventory(common, objects) === stamp) {
          return await recordHistory(dir, stamp);
        }
      }
    }
  } catch {
    // A missing directory, concurrent repack or unavailable cache requires the exact walk.
  }
  return walkHistory(root, home);
}

async function walkHistory(root: string, home: string): Promise<boolean> {
  const found =
    execFileSync(
      'git',
      [...git, 'log', '--all', '--reflog', '-n', '1', '--format=%H', '--', settings],
      { ...options(root), stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() !== '';
  if (found) await rememberOwnerHistory(root, home);
  return found;
}
