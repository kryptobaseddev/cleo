/**
 * A learning pass writes each link once, however many pairs stand behind it, names real graph
 * nodes, and counts only what this computer retrieved (T16863, T16895). Real project store in a
 * temp dir.
 *
 * @task T16863
 * @task T16895
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStableDeviceId } from '../../llm/stable-device-id.js';
import { applyStdpPlasticity, type StdpPlasticityOptions } from '../brain-stdp.js';
import { nodesForRetrievals } from './helpers/retrieval-nodes.js';

const ALL: StdpPlasticityOptions = { minNewLink: 0 };
const BASE = Date.now() - 3_600_000;
const sqlTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

let tempDir: string;
let db: DatabaseSync;

const count = (table: string): number =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
const links = (): Record<string, unknown>[] =>
  db
    .prepare(
      `SELECT from_id, to_id, round(weight, 9) AS weight, reinforcement_count AS ups,
              depression_count AS downs
       FROM brain_page_edges WHERE edge_type = 'co_retrieved' ORDER BY 1, 2`,
    )
    .all();
/** The i-th retrieval of a fixed series: 2 or 3 of 7 entries, 20 s apart, two sessions in turn. */
const ENTRIES = (i: number): string[] => [
  `O-${i % 7}`,
  `O-${(i * 3) % 5}x`,
  ...(i % 2 ? ['O-hub'] : []),
];
function retrieve(i: number, ids = ENTRIES(i), uid: string | null = null): void {
  db.prepare(
    `INSERT INTO brain_retrieval_log (query, entry_ids, entry_count, source, session_id, created_at, uid)
     VALUES ('q', ?, ?, 'find', ?, ?, ?)`,
  ).run(JSON.stringify(ids), ids.length, `s${i % 2}`, sqlTime(BASE + i * 20_000), uid);
}

async function open(nodes = true): Promise<void> {
  const { closeBrainDb, getBrainDb, getBrainNativeDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  tempDir = await mkdtemp(join(tmpdir(), 'cleo-few-rows-'));
  await mkdir(join(tempDir, '.cleo'), { recursive: true });
  process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  await getBrainDb(tempDir);
  const handle = getBrainNativeDb(tempDir);
  if (!handle) throw new Error('no brain handle');
  db = handle;
  if (nodes) nodesForRetrievals(db);
}
async function close(): Promise<void> {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  delete process.env['CLEO_DIR'];
  await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
}

describe('a learning pass writes few rows (T16863)', () => {
  beforeEach(() => open());
  afterEach(async () => {
    vi.restoreAllMocks();
    await close();
  });

  it('one pass gives the weights of a pass after every retrieval, with one row for each link', async () => {
    for (let i = 0; i < 24; i++) {
      retrieve(i);
      await applyStdpPlasticity(tempDir, ALL);
    }
    const step = links();
    const stepEvents = count('brain_plasticity_events');
    await close();

    await open();
    for (let i = 0; i < 24; i++) retrieve(i);
    const history = count('brain_weight_history');
    const pass = await applyStdpPlasticity(tempDir, ALL);
    expect(links()).toEqual(step);
    expect(pass.retrievalsCounted).toBe(24);
    expect(pass.pairsExamined).toBeGreaterThan(5 * step.length);
    expect([pass.linksWritten, pass.edgesCreated]).toEqual([step.length, step.length]);
    expect(count('brain_plasticity_events')).toBeLessThanOrEqual(step.length);
    expect(stepEvents).toBeGreaterThan(3 * step.length);
    expect(count('brain_weight_history')).toBe(history);

    // The sum of the summed rows is the weight that was learned.
    const sum = Number(
      db.prepare('SELECT SUM(delta_w) AS s FROM brain_plasticity_events').get()?.s,
    );
    const weight = step.reduce((total, link) => total + Number(link.weight), 0);
    expect(sum).toBeCloseTo(weight, 5);
  });

  it('spreads the work over several passes and says how much waits', async () => {
    for (let i = 0; i < 24; i++) retrieve(i);
    await applyStdpPlasticity(tempDir, ALL);
    const whole = links();
    await close();

    await open();
    for (let i = 0; i < 24; i++) retrieve(i);
    const maxLinks = Math.ceil(whole.length / 8);
    const left: number[] = [];
    for (let pass = 0; pass < 400 && left.at(-1) !== 0; pass++) {
      const { linksWritten, retrievalsLeft } = await applyStdpPlasticity(tempDir, {
        ...ALL,
        maxLinks,
      });
      expect(linksWritten).toBeGreaterThan(0);
      expect(linksWritten).toBeLessThanOrEqual(maxLinks);
      left.push(retrievalsLeft);
    }
    expect(left.length).toBeGreaterThan(24); // so passes ended inside a retrieval
    expect(left.at(-1)).toBe(0);
    expect(left).toEqual([...left].sort((a, b) => b - a));
    expect(links()).toEqual(whole);
  });

  it('a pass stopped while it writes goes on at the next link and writes none twice', async () => {
    for (let i = 0; i < 24; i++) retrieve(i);
    await applyStdpPlasticity(tempDir, ALL);
    const whole = links();
    await close();

    await open();
    for (let i = 0; i < 24; i++) retrieve(i);
    let written = 0;
    let passes = 0;
    while (written < whole.length && passes++ < 100) {
      let at = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (at += 50));
      let asked = 0;
      const part = await applyStdpPlasticity(tempDir, {
        ...ALL,
        shouldStop: () => (++asked > 3 ? 'time-budget' : null),
      });
      clock.mockRestore();
      written += part.linksWritten;
      if (written < whole.length) {
        expect(part.retrievalsCounted).toBe(0);
        expect(part.retrievalsLeft).toBeGreaterThanOrEqual(24); // none is lost, and it says so
      }
      // New retrievals that arrive between the parts wait for their own pass.
      if (passes === 2) for (let i = 24; i < 30; i++) retrieve(i);
    }
    expect(passes).toBeGreaterThan(3);
    expect(written).toBe(whole.length);
    expect(links()).toEqual(whole);
    expect(count('brain_plasticity_events')).toBeLessThanOrEqual(whole.length);

    await applyStdpPlasticity(tempDir, ALL);
    await applyStdpPlasticity(tempDir, ALL);
    const later = links();
    await close();
    await open();
    for (let i = 0; i < 24; i++) retrieve(i);
    await applyStdpPlasticity(tempDir, ALL);
    for (let i = 24; i < 30; i++) retrieve(i);
    await applyStdpPlasticity(tempDir, ALL);
    expect(later.map(({ from_id, to_id, ups }) => [from_id, to_id, ups])).toEqual(
      links().map(({ from_id, to_id, ups }) => [from_id, to_id, ups]),
    );
  });

  it('makes a new link only from a weight of 0.05, and keeps changing one that exists', async () => {
    retrieve(0, ['O-a']);
    retrieve(90, ['O-b']); // 30 minutes later: 0.05 * 1.5 / e = 0.028
    retrieve(91, ['O-c']); // 20 s after O-b: 0.028
    retrieve(91, ['O-d']); // at once: 0.075
    const pass = await applyStdpPlasticity(tempDir);
    expect(links().map((l) => [l.from_id, l.to_id])).toEqual([
      ['observation:O-c', 'observation:O-d'],
    ]);
    expect(pass.linksTooWeak).toBe(5);
    retrieve(92, ['O-c']);
    await applyStdpPlasticity(tempDir);
    const link = links().find((l) => l.to_id === 'observation:O-d');
    expect(link).toMatchObject({ ups: 1, downs: 1 }); // O-d before O-c weakens it
  });

  it('adds its sum to a weight that another step changed while it wrote', async () => {
    retrieve(0, ['O-a', 'O-b']);
    await applyStdpPlasticity(tempDir);
    retrieve(1, ['O-a', 'O-b']);
    const before = Number(links()[0]?.weight);
    const quiet = before + 0.05; // each more pair of the same moment adds 0.05 at most
    await applyStdpPlasticity(tempDir, {
      shouldStop: () => {
        db.prepare(
          "UPDATE brain_page_edges SET weight = weight + 0.2 WHERE from_id = 'observation:O-a'",
        ).run();
        return null;
      },
    });
    expect(Number(links()[0]?.weight)).toBeGreaterThan(quiet + 0.1);
  });
});

describe('learned links name real nodes (T16895)', () => {
  beforeEach(() => open(false));
  afterEach(close);

  it('by the kind of the entry, and none for an entry without a node, in Steps 6 and 9b', async () => {
    const node = db.prepare(
      `INSERT INTO brain_page_nodes (id, node_type, label, quality_score, created_at, last_activity_at)
       VALUES (?, ?, 'n', 0.5, datetime('now'), datetime('now'))`,
    );
    for (const [id, type] of [
      ['decision:D11294', 'decision'],
      ['learning:L-15b3dad6', 'learning'],
      ['pattern:P-f93eb84a', 'pattern'],
      ['observation:O-3fc4709d', 'observation'],
    ] as const)
      node.run(id, type);
    const ids = ['D11294', 'L-15b3dad6', 'P-f93eb84a', 'O-3fc4709d', 'O-gone'];
    for (const [i, query] of ['q1', 'q2', 'q3'].entries()) {
      retrieve(i, ids);
      db.prepare('UPDATE brain_retrieval_log SET query = ? WHERE id = ?').run(query, i + 1);
    }
    const real = () =>
      links().every(({ from_id, to_id }) =>
        [from_id, to_id].every((id) =>
          db.prepare('SELECT 1 FROM brain_page_nodes WHERE id = ?').get(String(id)),
        ),
      );
    const { strengthenCoRetrievedEdgesForTest } = await import('../brain-lifecycle.js');
    expect(await strengthenCoRetrievedEdgesForTest(tempDir)).toBe(6); // the pairs of four
    expect([links().length, real()]).toEqual([6, true]);
    const pass = await applyStdpPlasticity(tempDir, ALL);
    expect(pass.entriesWithoutNode).toBe(1);
    expect([links().length, real()]).toEqual([12, true]);
  });
});

describe('two computers count a retrieval once (T16863)', () => {
  afterEach(close);

  it('each counts only what it retrieved itself, whatever sync brought', async () => {
    /** One store that holds the retrievals of both computers, as sync leaves them. */
    const learn = async (ownPart: 0 | 1): Promise<Set<unknown>> => {
      await open();
      db.exec(`CREATE TABLE IF NOT EXISTS _sync_row_meta (tbl TEXT NOT NULL, uid TEXT NOT NULL,
          hlc TEXT NOT NULL, fhlc TEXT, origin TEXT NOT NULL, actor TEXT, version INTEGER NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tbl, uid)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT NOT NULL)`);
      db.prepare('INSERT INTO _sync_replica (replica_id, device_id) VALUES (?, ?)').run(
        'mine',
        getStableDeviceId(),
      );
      const meta = db.prepare(
        "INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version) VALUES ('brain_retrieval_log', ?, 'h', ?, 1)",
      );
      for (let i = 0; i < 20; i++) {
        const uid = `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`;
        retrieve(i, undefined, uid);
        meta.run(uid, i % 2 === ownPart ? 'mine' : 'other');
      }
      const pass = await applyStdpPlasticity(tempDir, ALL);
      expect([pass.retrievalsCounted, pass.retrievalsLeft]).toEqual([10, 0]);
      const rows = new Set(
        db
          .prepare('SELECT retrieval_log_id AS r FROM brain_plasticity_events')
          .all()
          .map((e) => e.r),
      );
      return rows;
    };
    const first = await learn(0);
    await close();
    const second = await learn(1);
    expect(first.size).toBeGreaterThan(0);
    expect(second.size).toBeGreaterThan(0);
    expect([...first].filter((row) => second.has(row))).toEqual([]);
  });
});
