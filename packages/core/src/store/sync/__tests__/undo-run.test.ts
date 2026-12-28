/**
 * An unframed BRAIN run is taken back exactly from the journal: rows, queue and
 * undo as before it, later writes of others kept, any unexplained value refused
 * (T16063).
 *
 * @task T16063
 */

import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureFts5Tables } from '../../../memory/brain-search.js';
import { tryAcquireDreamLock } from '../../../memory/dream-lock.js';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../../dual-scope-db.js';
import { openCleoDbSnapshot } from '../../open-cleo-db.js';
import { finishCaptureFrame, openCaptureFrame, setCaptureEnabled } from '../capture.js';
import { setSyncFlag } from '../flags.js';
import {
  applyRunUndo,
  exportRun,
  planRunUndo,
  redoRunUndo,
  runUndoStorePath,
} from '../undo-run.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');

let dir: string;
let dbPath: string;
let db: DatabaseSync;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-undo-run-'));
  mkdirSync(join(dir, 'project', '.cleo'), { recursive: true });
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  dbPath = join(dir, 'project', '.cleo', 'cleo.db');
  const handle = await openDualScopeDbAtPath('project', dbPath);
  db = handle.db.$client as DatabaseSync;
  // Added by the drizzle-brain lineage (T13719), which this opener does not run.
  db.exec('ALTER TABLE brain_observations ADD COLUMN prune_candidate INTEGER DEFAULT 0');
  ensureFts5Tables(db);
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  db.exec("INSERT INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', '')");
  for (const id of ['O-1', 'O-2', 'O-3']) observation(id);
  db.exec(
    `INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight) VALUES ('a', 'b', 'co_retrieved', 0.1)`,
  );
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function observation(id: string): void {
  db.prepare(
    `INSERT INTO brain_observations (id, type, title, narrative, quality_score, citation_count, uid, birth_fp)
     VALUES (?, 'discovery', ?, 'it''s text', 0.525, 2, ?, ?)`,
  ).run(id, `title ${id}`, `uid-${id}`, `fp-${id}`);
}

const lastSeq = (): number =>
  (db.prepare('SELECT coalesce(max(seq), 0) AS n FROM _sync_capture').get() as { n: number }).n;

/** The writes of a consolidation: no frame, several per row, one of each kind. */
function run(): { fromSeq: number; toSeq: number } {
  const fromSeq = lastSeq() + 1;
  db.exec(`
    UPDATE brain_observations SET quality_score = 0.515, updated_at = 'run-1' WHERE id = 'O-1';
    UPDATE brain_observations SET memory_tier = 'long', updated_at = 'run-2' WHERE id = 'O-1';
    UPDATE brain_observations SET invalid_at = 'run', updated_at = 'run' WHERE id = 'O-2';
    INSERT INTO brain_observations (id, type, title, narrative, uid, birth_fp)
      VALUES ('O-sum', 'discovery', 'Consolidated', 'summary', 'uid-sum', 'fp-sum');
    UPDATE brain_observations SET superseded_by = 'O-sum', invalid_at = 'run', citation_count = 0,
      prune_candidate = 1 WHERE id = 'O-3';
    UPDATE brain_observations SET citation_count = 2 WHERE id = 'O-sum';
    INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight) VALUES ('a', 'c', 'co_retrieved', 0.30000000000000004);
    UPDATE brain_page_edges SET weight = 0.7 WHERE from_id = 'a';
    INSERT INTO brain_plasticity_events (source_node, target_node, delta_w, kind) VALUES ('a', 'c', 9e999, 'ltp');
    INSERT INTO brain_weight_history (edge_from_id, edge_to_id, edge_type, weight_after, delta_weight, event_kind, source_plasticity_event_id)
      VALUES ('a', 'c', 'co_retrieved', 0.1, 0.1, 'ltp', last_insert_rowid());`);
  return { fromSeq, toSeq: lastSeq() };
}

/** A framed write of another session. */
function foreign(sql: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'other');
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

/** Every row of the tables a run or its undo touches. */
function dump(...without: string[]): Record<string, unknown[]> {
  return Object.fromEntries(
    [
      'brain_observations',
      'brain_page_edges',
      'brain_plasticity_events',
      'brain_weight_history',
      '_sync_capture',
      '_sync_undo',
    ]
      .filter((t) => !without.includes(t))
      .map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
  );
}

function snapshot(name: string): ReturnType<typeof openCleoDbSnapshot> {
  const path = join(dir, name);
  db.prepare('VACUUM INTO ?').run(path);
  return openCleoDbSnapshot(path);
}

function undo(range: { fromSeq: number; toSeq: number }, before?: DatabaseSync) {
  const { captures, digest } = planRunUndo(db, range, before);
  return applyRunUndo(db, { range, before, expect: { captures, digest } }).plan;
}

describe('undo of an unframed BRAIN run (T16063)', () => {
  it('restores rows, queue and undo exactly, then finds nothing left', () => {
    const before = snapshot('before.db');
    const was = dump();
    const range = run();
    const plan = undo(range, before.db);
    expect(plan.unflag).toEqual(['O-3']);
    expect([plan.keptColumns, plan.keptRows]).toEqual([[], []]);
    expect(dump()).toEqual(was);
    expect(
      db
        .prepare(
          "SELECT id FROM brain_observations_fts WHERE brain_observations_fts MATCH 'summary'",
        )
        .all(),
    ).toEqual([]);
    expect(planRunUndo(db, range, before.db)).toMatchObject({
      captures: 0,
      restore: [],
      remove: [],
    });
    before.close();
  });

  it('keeps later writes of others, and an inserted row they touched or reference', () => {
    const range = run();
    const queued = lastSeq();
    foreign(`
      UPDATE brain_observations SET quality_score = 0.9 WHERE id = 'O-1';
      UPDATE brain_page_edges SET weight = 0.8 WHERE to_id = 'c';
      INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type) VALUES ('observation', 'O-sum', 'T1', 'produced_by');`);
    const later = db.prepare('SELECT * FROM _sync_capture WHERE seq > ?').all(queued);
    const plan = undo(range);
    expect(plan.keptColumns).toEqual([
      { tbl: 'brain_observations', rk: `["'O-1'"]`, column: 'quality_score' },
    ]);
    expect(plan.keptRows.map((r) => r.reason)).toEqual([
      'a memory link references it',
      'another writer changed it later',
    ]);
    expect(
      db
        .prepare(
          'SELECT id, quality_score AS q, memory_tier AS t, invalid_at AS i FROM brain_observations ORDER BY id',
        )
        .all(),
    ).toEqual([
      { id: 'O-1', q: 0.9, t: 'short', i: null },
      { id: 'O-2', q: 0.525, t: 'short', i: null },
      { id: 'O-3', q: 0.525, t: 'short', i: null },
      { id: 'O-sum', q: null, t: 'short', i: null },
    ]);
    // The kept rows keep every capture they need to reach another device.
    const left = db
      .prepare('SELECT seq, op, tbl FROM _sync_capture WHERE seq BETWEEN ? AND ?')
      .all(range.fromSeq, range.toSeq) as Array<{ seq: number }>;
    expect(left.map((r) => r.seq)).toEqual(plan.keptSeqs);
    expect(left).toHaveLength(4);
    expect(db.prepare('SELECT * FROM _sync_capture WHERE seq > ?').all(queued)).toEqual(later);
  });

  it('refuses an unexplained value, a changed queue and a store that still syncs, changing nothing', () => {
    const range = run();
    const { captures, digest } = planRunUndo(db, range);
    const expected = { captures, digest };
    const untouched = (fn: () => void, message: RegExp): void => {
      const was = dump();
      expect(fn).toThrow(message);
      expect(dump()).toEqual(was);
    };
    untouched(
      () => applyRunUndo(db, { range, expect: { captures: captures + 1, digest } }),
      /sealed or changed/,
    );
    setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA });
    untouched(() => applyRunUndo(db, { range, expect: expected }), /cleo sync disable/);
    setSyncFlag(db, 'sync.seal', false, { schemaRoot: SYNC_SCHEMA });
    db.exec("INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')");
    db.exec("UPDATE brain_observations SET memory_tier = 'medium' WHERE id = 'O-1'");
    db.exec('DELETE FROM cleo_trigger_suspend');
    untouched(
      () => applyRunUndo(db, { range, expect: expected }),
      /memory_tier is not what the run wrote/,
    );
  });

  it('refuses a before snapshot taken after the run started', () => {
    const range = run();
    const late = snapshot('late.db');
    expect(() => planRunUndo(db, range, late.db)).toThrow(/not taken before the run/);
    late.close();
  });

  it('names the store the dream lock guards, and refuses when CLEO_DIR is another one', async () => {
    const project = join(dir, 'project');
    const other = join(dir, 'other', '.cleo');
    mkdirSync(other, { recursive: true });
    for (const cleoDir of [undefined, join(project, '.cleo')]) {
      vi.stubEnv('CLEO_DIR', cleoDir);
      expect(runUndoStorePath(project)).toBe(dbPath);
      const lock = await tryAcquireDreamLock(project);
      expect(realpathSync(lock?.path ?? '')).toBe(
        join(realpathSync(project), '.cleo', 'dream.lock'),
      );
      await lock?.release();
    }
    for (const cleoDir of [other, join(dir, 'missing', '.cleo')]) {
      vi.stubEnv('CLEO_DIR', cleoDir);
      expect(() => runUndoStorePath(project)).toThrow(/CLEO resolves it to/);
    }
  });

  it('puts an undone run back from its export', () => {
    const before = snapshot('before.db');
    const range = run();
    const ran = dump();
    const path = join(dir, 'captures.jsonl.gz');
    const file = exportRun(db, range, path);
    const plan = undo(range, before.db);
    expect(redoRunUndo(db, plan, path, file.sha256)).toBe(file.rows);
    expect(dump()).toEqual(ran);
    copyFileSync(path, `${path}.x`);
    expect(() => redoRunUndo(db, plan, `${path}.x`, 'other')).toThrow(/differs from its receipt/);
    before.close();
  });
});
