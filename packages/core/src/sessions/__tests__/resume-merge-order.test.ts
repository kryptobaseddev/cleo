/**
 * Derived merge order (T14998): three chained migration PRs, numbered and
 * merged out of journal order, are ordered by journal timestamp with each
 * re-chain flagged; PRs without migrations follow task depends edges.
 *
 * @task T14998
 */

import type { ResumeMergeQueue, ResumePr } from '@cleocode/contracts';
import { describe, expect, it } from 'vitest';
import { deriveMergeOrder, type MigrationSource, readPrMigrations } from '../resume-merge-order.js';

const DIR = 'drizzle';
const T0708 = Date.UTC(2026, 11, 16, 7, 8);
const T0709 = Date.UTC(2026, 11, 16, 7, 9);
const T0710 = Date.UTC(2026, 11, 16, 7, 10);
const T0711 = Date.UTC(2026, 11, 16, 7, 11);

type Entry = { idx: number; when: number; tag: string; id: string; prevId: string };
const M0708: Entry = { idx: 708, when: T0708, tag: '0708_base', id: 'id-0708', prevId: 'id-0707' };

/** A repository whose refs each hold a drizzle journal and snapshots. */
function repo(refs: Record<string, Entry[]>, files: Record<number, string[]>): MigrationSource {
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
function paths(entry: Entry): string[] {
  return [
    `${DIR}/meta/_journal.json`,
    `${DIR}/meta/0${entry.idx}_snapshot.json`,
    `${DIR}/${entry.tag}.sql`,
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
async function order(refs: Record<string, Entry[]>, files: Record<number, string[]>) {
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
      prFiles: async () => new Map([[7, [`${dir}/20261216071000_t1-x/migration.sql`]]]),
      fileAt: async () => null,
      listDir: async () => ['20261215090000_t0-y', 'README.md'],
    };
    const read = await readPrMigrations([pr(7)], 'main', source);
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
