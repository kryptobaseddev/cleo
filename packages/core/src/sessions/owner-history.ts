/**
 * Advisory module-load probe only. All enrollment decisions still run through
 * ownerEnrollmentStatus. Never use a briefing cache to authorize an operation.
 * @task T15469
 * @task T15470
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { atomicWrite, safeReadFile } from '../store/atomic.js';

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

function cachePath(root: string, home: string): string {
  return join(home, 'cache', 'owner-history-v1', createHash('sha256').update(root).digest('hex'));
}

/** Preserve a positive signal independently of any concurrent proof of absence. */
export async function rememberOwnerHistory(root: string, home: string): Promise<void> {
  const seen = cachePath(root, home) + '.seen';
  if (!existsSync(seen)) await atomicWrite(seen, '1', { mode: 0o600 }).catch(() => {});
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

/** A hit only requests full verification. Never cache the outcome of that verification. */
export async function hasOwnerHistory(root: string, home: string): Promise<boolean> {
  const base = cachePath(root, home);
  const seen = base + '.seen';
  if (existsSync(seen)) return true;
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
    // Native Git is cheaper in small projects. Only optimize whole repositories.
    if (
      shallow === 'false' &&
      common &&
      objects &&
      isAbsolute(common) &&
      isAbsolute(objects) &&
      prefix === '' &&
      end === '' &&
      extra === undefined &&
      readdirSync(join(common, 'worktrees')).length >= 8
    ) {
      const stamp = inventory(common, objects);
      if (stamp && (await safeReadFile(base)) === stamp) return existsSync(seen);
      if (stamp && proveAbsent(root) && inventory(common, objects) === stamp) {
        await atomicWrite(base, stamp, { mode: 0o600 });
        return existsSync(seen);
      }
    }
  } catch {
    // A missing directory, concurrent repack or unavailable cache requires the exact walk.
  }
  const found =
    execFileSync(
      'git',
      [...git, 'log', '--all', '--reflog', '-n', '1', '--format=%H', '--', settings],
      { ...options(root), stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim() !== '';
  if (found) await rememberOwnerHistory(root, home);
  return found;
}
