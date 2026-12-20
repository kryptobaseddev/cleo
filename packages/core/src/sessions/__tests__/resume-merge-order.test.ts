/**
 * Derived merge order (T14998): three chained migration PRs, numbered and
 * merged out of journal order, are ordered by journal timestamp with each
 * re-chain flagged; PRs without migrations follow task depends edges.
 *
 * @task T14998
 */

import { execFileSync } from 'node:child_process';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ResumeMergeQueue, ResumePr } from '@cleocode/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hardenedGitEnv } from '../../git/bounded-git.js';
import { allocateScratch, releaseScratch } from '../../paths.js';
import type { TrainPr } from '../../tasks/merge-train.js';
import {
  deriveMergeOrder,
  ghMigrationSource,
  type MigrationSource,
  type PrFile,
  readPrMigrations,
} from '../resume-merge-order.js';

const DIR = 'drizzle';
const T0708 = Date.UTC(2026, 11, 16, 7, 8);
const T0709 = Date.UTC(2026, 11, 16, 7, 9);
const T0710 = Date.UTC(2026, 11, 16, 7, 10);
const T0711 = Date.UTC(2026, 11, 16, 7, 11);

type Entry = { idx: number; when: number; tag: string; id: string; prevId: string };
const M0708: Entry = { idx: 708, when: T0708, tag: '0708_base', id: 'id-0708', prevId: 'id-0707' };

/** A repository whose refs each hold a drizzle journal and snapshots. */
function repo(refs: Record<string, Entry[]>, files: Record<number, PrFile[]>): MigrationSource {
  return {
    prFiles: async () => new Map(Object.entries(files).map(([n, p]) => [Number(n), p])),
    async fileAt(ref, path) {
      const entries = refs[ref];
      if (!entries) return null;
      if (path === `${DIR}/meta/_journal.json`)
        return JSON.stringify({
          version: '7',
          entries: entries.map(({ idx, when, tag }) => ({ idx, when, tag })),
        });
      const e = entries.find(
        (x) => path === `${DIR}/meta/${String(x.idx).padStart(4, '0')}_snapshot.json`,
      );
      return e ? JSON.stringify({ id: e.id, prevId: e.prevId }) : null;
    },
    listDir: async () => [],
  };
}

/** The paths a PR adding `entry` changes. */
function paths(entry: Entry): PrFile[] {
  return [
    { path: `${DIR}/meta/_journal.json`, change: 'modified' },
    { path: `${DIR}/meta/0${entry.idx}_snapshot.json`, change: 'added' },
    { path: `${DIR}/${entry.tag}.sql`, change: 'added' },
  ];
}

function pr(number: number, tasks: string[] = []): ResumePr {
  return {
    number,
    headSha: `head-${number}`,
    review: null,
    action: 'skip',
    reason: 'fixture',
    tasks,
  };
}

/** Read the PRs' migrations and derive the order, as cleo resume does. */
async function order(refs: Record<string, Entry[]>, files: Record<number, PrFile[]>) {
  const prs = Object.keys(files).map((n) => pr(Number(n)));
  const read = await readPrMigrations(prs, 'main', repo(refs, files));
  const queue: ResumeMergeQueue = {
    available: true,
    prs: prs.map((p) => {
      const migrations = read.byPr.get(p.number);
      return migrations ? { ...p, migrations } : p;
    }),
    migrationTips: read.tips,
  };
  return deriveMergeOrder(queue, new Map());
}

describe('migration-chain PRs (T14998)', () => {
  // #3183 0709 -> #3200 0710 -> #3199 0711: PR numbers do not follow the journal.
  const m0709: Entry = { idx: 709, when: T0709, tag: '0709_a', id: 'id-0709', prevId: 'id-0708' };
  const m0710: Entry = { idx: 710, when: T0710, tag: '0710_b', id: 'id-0710', prevId: 'id-0709' };
  const m0711: Entry = { idx: 711, when: T0711, tag: '0711_c', id: 'id-0711', prevId: 'id-0710' };

  it('orders by journal timestamp and chains each PR onto the one before it', async () => {
    const result = await order(
      {
        main: [M0708],
        'head-3183': [M0708, m0709],
        'head-3200': [M0708, m0709, m0710],
        'head-3199': [M0708, m0709, m0710, m0711],
      },
      { 3199: paths(m0711), 3183: paths(m0709), 3200: paths(m0710) },
    );
    expect(result.migrations.map((s) => [s.pr, s.tags, s.waitsOn, s.rechain])).toEqual([
      [3183, ['0709_a'], null, false],
      [3200, ['0710_b'], 3183, false],
      [3199, ['0711_c'], 3200, false],
    ]);
    expect(result.others).toEqual([]);
  });

  it('flags a re-chain with the PR it waits on when parallel PRs share a prevId', async () => {
    const onMain = (e: Entry): Entry => ({
      ...e,
      idx: 709,
      tag: `0709_${e.tag.slice(5)}`,
      prevId: 'id-0708',
    });
    const a = m0709;
    const b = { ...onMain(m0710), when: T0710 };
    const c = { ...onMain(m0711), when: T0711 };
    const result = await order(
      { main: [M0708], 'head-3183': [M0708, a], 'head-3200': [M0708, b], 'head-3199': [M0708, c] },
      { 3199: paths(c), 3183: paths(a), 3200: paths(b) },
    );
    expect(result.migrations.map((s) => [s.pr, s.waitsOn, s.rechain])).toEqual([
      [3183, null, false],
      [3200, 3183, true],
      [3199, 3200, true],
    ]);
    expect(result.migrations[1]?.reason).toContain(
      'prevId id-0708 must re-chain onto #3183 0709_a (id-0709)',
    );
    expect(result.migrations[1]?.reason).toContain('slot 0709_b must follow 0709_a');
  });

  it('flags the remaining PRs after the last one merged first', async () => {
    // #3199 (0711) merged before the other two: main's tip is now 0711.
    const result = await order(
      {
        main: [M0708, m0711],
        'head-3183': [M0708, m0709],
        'head-3200': [M0708, m0709, m0710],
      },
      { 3183: paths(m0709), 3200: paths(m0710) },
    );
    expect(result.migrations.map((s) => [s.pr, s.tags, s.waitsOn, s.rechain])).toEqual([
      [3183, ['0709_a'], null, true],
      [3200, ['0710_b'], 3183, true],
    ]);
    expect(result.migrations[0]?.reason).toContain(
      're-chain onto 0711_c on the default branch (id-0711)',
    );
    expect(result.migrations[0]?.reason).toContain('the migrator skips older entries');
    expect(result.migrations[1]?.reason).toBe('re-chain after #3183 re-chains');
  });

  it('reads migration folders named by timestamp', async () => {
    const dir = 'packages/core/migrations/drizzle-tasks';
    const source: MigrationSource = {
      prFiles: async () =>
        new Map([[7, [{ path: `${dir}/20261216071000_t1-x/migration.sql`, change: 'added' }]]]),
      // CLEO's layout has no snapshot.json: nothing is probed for one.
      fileAt: async (_ref, path) => {
        throw new Error(`unexpected probe of ${path}`);
      },
      listDir: async () => ['20261215090000_t0-y', 'README.md'],
    };
    const read = await readPrMigrations([pr(7)], 'main', source);
    expect(read.unread).toEqual(new Map());
    expect(read.byPr.get(7)).toEqual([
      {
        directory: dir,
        tag: '20261216071000_t1-x',
        when: '2026-12-16T07:10:00.000Z',
        id: null,
        prevId: null,
      },
    ]);
    expect(read.tips).toEqual([
      { directory: dir, tag: '20261215090000_t0-y', when: '2026-12-15T09:00:00.000Z', id: null },
    ]);
  });
});

describe('PRs without migrations (T14998)', () => {
  it('orders by task depends edges and reports cycles and missing edges', () => {
    const queue: ResumeMergeQueue = {
      available: true,
      prs: [pr(1, ['T3']), pr(2, ['T1']), pr(3, ['T2']), pr(4, ['T5']), pr(5, ['T6']), pr(6)],
    };
    const deps = new Map([
      ['T3', ['T2']], // #1 after #3
      ['T2', ['T1']], // #3 after #2
      ['T1', ['T9']], // nothing open delivers T9
      ['T5', ['T6']], // #4 <-> #5
      ['T6', ['T5']],
    ]);
    const result = deriveMergeOrder(queue, deps);
    expect(result.others).toEqual([
      { pr: 2, after: [] },
      { pr: 3, after: [2] },
      { pr: 1, after: [3] },
      { pr: 6, after: [] },
    ]);
    expect(result.cycle).toEqual([4, 5]);
    expect(result.missing).toEqual([
      { pr: 2, taskId: 'T1', dependsOn: 'T9', reason: 'no open PR delivers T9' },
      { pr: 6, taskId: null, dependsOn: null, reason: 'the PR body names no task' },
    ]);
  });
});

describe('review fixes on #3204 (T14998)', () => {
  const dir = 'packages/core/migrations/drizzle-tasks';

  it('counts only added migrations; edits and deletes of released ones are reported apart', async () => {
    const source: MigrationSource = {
      prFiles: async () =>
        new Map<number, PrFile[]>([
          [
            8,
            [
              { path: `${dir}/20261101000000_old/migration.sql`, change: 'modified' },
              { path: `${dir}/20261102000000_gone/migration.sql`, change: 'deleted' },
              { path: `${DIR}/0005_x.sql`, change: 'modified' },
            ],
          ],
          [9, [{ path: `${dir}/20261216071000_t1-x/migration.sql`, change: 'added' }]],
        ]),
      fileAt: async () => null,
      listDir: async () => ['20261215090000_t0-y'],
    };
    const read = await readPrMigrations([pr(8), pr(9)], 'main', source);
    expect(read.byPr.has(8)).toBe(false);
    expect(read.edits.get(8)).toEqual([
      {
        directory: dir,
        tag: '20261101000000_old',
        path: `${dir}/20261101000000_old/migration.sql`,
        change: 'modified',
      },
      {
        directory: dir,
        tag: '20261102000000_gone',
        path: `${dir}/20261102000000_gone/migration.sql`,
        change: 'deleted',
      },
      { directory: DIR, tag: '0005_x', path: `${DIR}/0005_x.sql`, change: 'modified' },
    ]);
    const result = deriveMergeOrder(
      {
        available: true,
        prs: [pr(8), { ...pr(9), migrations: read.byPr.get(9) ?? [] }],
        migrationTips: read.tips,
      },
      new Map(),
    );
    expect(result.migrations.map((s) => [s.pr, s.rechain])).toEqual([[9, false]]);
  });

  it('isolates a PR whose reads fail; the others are still read', async () => {
    const m0709: Entry = { idx: 709, when: T0709, tag: '0709_a', id: 'id-0709', prevId: 'id-0708' };
    const good = repo(
      { main: [M0708], 'head-1': [M0708, m0709] },
      { 1: paths(m0709), 2: paths(m0709) },
    );
    const source: MigrationSource = {
      ...good,
      async fileAt(ref, path) {
        if (ref === 'head-2') throw new Error('gh api: HTTP 502 Bad Gateway');
        return good.fileAt(ref, path);
      },
    };
    const read = await readPrMigrations([pr(1), pr(2)], 'main', source);
    expect(read.byPr.get(1)?.map((m) => m.tag)).toEqual(['0709_a']);
    expect(read.byPr.has(2)).toBe(false);
    expect(read.unread.get(2)).toContain('HTTP 502');
    expect(read.unread.has(1)).toBe(false);
  });
});

describe('ghMigrationSource (T14998)', () => {
  let bin: string | null = null;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (bin) releaseScratch(bin);
    bin = null;
  });

  it('reads exact same-repo blobs, ignoring dirty files and replacement refs, with GitHub fallback', async () => {
    const cwd = allocateScratch({ owner: 'resume-merge-order', purpose: 'local-head' });
    bin = cwd;
    const env = hardenedGitEnv([
      ['user.name', 'Fixture'],
      ['user.email', 'test@example.invalid'],
      ['commit.gpgsign', 'false'],
    ]);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    const journal = 'drizzle/meta/_journal.json';
    const snap = 'drizzle/meta/0709_snapshot.json';
    const link = 'drizzle/meta/0710_snapshot.json';
    await mkdir(join(cwd, 'drizzle/meta'), { recursive: true });
    await writeFile(join(cwd, journal), 'committed journal\n');
    await writeFile(join(cwd, snap), 'committed snapshot\n');
    await symlink('_journal.json', join(cwd, link));
    git('add', 'drizzle');
    git('commit', '-qm', 'head');
    const headSha = git('rev-parse', 'HEAD');
    await writeFile(join(cwd, journal), 'other commit');
    git('commit', '-qam', 'replacement');
    git('replace', headSha, 'HEAD');
    await writeFile(join(cwd, snap), 'dirty');
    await writeFile(join(cwd, 'gh'), '#!/bin/sh\nprintf remote\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${cwd}:${process.env.PATH ?? ''}`);
    const pr: TrainPr = {
      number: 7,
      headSha,
      baseRef: 'main',
      body: '',
      labels: [],
      isDraft: false,
    };
    const missing = 'f'.repeat(40);
    const source = await ghMigrationSource(cwd, [
      { ...pr, headRef: 'topic' },
      { ...pr, number: 8, headRef: 'new', headSha: missing },
    ]);
    expect(await source.fileAt(headSha, journal)).toBe('committed journal\n');
    expect(await source.fileAt(headSha, snap)).toBe('committed snapshot\n');
    expect(await source.fileAt(headSha, link)).toBe('remote');
    expect(await source.fileAt(headSha, 'drizzle/meta/missing')).toBe('remote');
    expect(await source.fileAt('main', journal)).toBe('remote');
    expect(await source.fileAt(missing, journal)).toBe('remote');
    expect(await source.fileAt(git('rev-parse', 'HEAD'), journal)).toBe('remote');
    const fork = await ghMigrationSource(cwd, [pr]);
    expect(await fork.fileAt(headSha, journal)).toBe('remote');
    await writeFile(join(cwd, 'gh'), '#!/bin/sh\necho "provider unavailable" >&2\nexit 1\n');
    await expect(source.fileAt(missing, journal)).rejects.toThrow('provider unavailable');
  });

  it.each([
    'timedOut',
    'overflowed',
  ] as const)('discards partial local output on %s', async (flag) => {
    bin = allocateScratch({ owner: 'resume-merge-order', purpose: 'partial' });
    await writeFile(join(bin, 'gh'), '#!/bin/sh\nprintf remote\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    const headSha = 'a'.repeat(40);
    const path = 'drizzle/meta/_journal.json';
    const source = await ghMigrationSource(bin, [
      {
        number: 7,
        headSha,
        headRef: 'topic',
        baseRef: 'main',
        body: '',
        labels: [],
        isDraft: false,
      },
    ]);
    const bounded = await import('../../git/bounded-git.js');
    const ok = { code: 0, stderr: '', timedOut: false, overflowed: false, spawnError: null };
    const git = vi
      .spyOn(bounded, 'runBoundedGit')
      .mockResolvedValueOnce({ ...ok, stdout: `100644 blob ${'b'.repeat(40)}\t${path}\0` })
      .mockResolvedValueOnce({ ...ok, stdout: 'partial', [flag]: true });
    try {
      expect(await source.fileAt(headSha, path)).toBe('remote');
      expect(git).toHaveBeenCalledTimes(2);
    } finally {
      git.mockRestore();
    }
  });

  it('lets Git finish while gh is still waiting for its own deadline', async () => {
    bin = allocateScratch({ owner: 'resume-merge-order', purpose: 'deadline' });
    // An event-loop callback must make progress while gh is alive.
    await writeFile(
      join(bin, 'gh'),
      `#!/bin/sh
while [ ! -e git-finished ]; do sleep 0.01; done
echo '[]'
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    vi.stubEnv('CLEO_GH_TIMEOUT_MS', '2000');
    const source = await ghMigrationSource(bin);
    const read = source.prFiles();
    const { runBoundedGit } = await import('../../git/bounded-git.js');
    const git = await runBoundedGit(['--version'], { cwd: bin, deadline: Date.now() + 1000 });
    expect(git.code).toBe(0);
    await writeFile(join(bin, 'git-finished'), '');
    expect(await read).toEqual(new Map());
  });

  it('reads change types from gh pr list and treats a missing directory as empty', async () => {
    bin = allocateScratch({ owner: 'resume-merge-order', purpose: 'github' });
    const list = JSON.stringify([
      {
        number: 5,
        files: [
          { path: 'd/20261216071000_x/migration.sql', changeType: 'ADDED', additions: 3 },
          { path: 'd/20261101000000_y/migration.sql', changeType: 'MODIFIED', additions: 1 },
        ],
      },
    ]);
    await writeFile(
      join(bin, 'gh'),
      `#!/bin/sh
case "$*" in
  "pr list"*) printf '%s' '${list}' ;;
  *contents/missing*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  *contents/d?ref=main*) printf 'a\\nb\\n' ;;
  *) exit 1 ;;
esac
`,
    );
    await chmod(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
    const source = await ghMigrationSource(bin);
    expect(await source.prFiles()).toEqual(
      new Map([
        [
          5,
          [
            { path: 'd/20261216071000_x/migration.sql', change: 'added' },
            { path: 'd/20261101000000_y/migration.sql', change: 'modified' },
          ],
        ],
      ]),
    );
    expect(await source.listDir('main', 'missing')).toEqual([]);
    expect(await source.listDir('main', 'd')).toEqual(['a', 'b']);
  });
});
