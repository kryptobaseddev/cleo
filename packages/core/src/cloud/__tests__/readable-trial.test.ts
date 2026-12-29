/**
 * The trial of a synthetic store against a stand-in server that keeps pages and
 * files and compares them (T16504): stopped at each local write and at each
 * lost answer, and with a wrong row and a missing file. No network.
 *
 * @task T16504
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import type { SyncReport, UploadPageItems } from '@cleocode/contracts/readable-sync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMigratedStore } from '../../store/__tests__/migrated-store.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import {
  ROW_IDENTITY_META_TABLE,
  ROW_IDENTITY_RECIPE,
  ROW_IDENTITY_RECIPE_KEY,
} from '../../store/row-identity.js';
import {
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../../store/sync/capture.js';
import { setSyncFlag } from '../../store/sync/flags.js';
import { readReadableStreams } from '../../store/sync/readable-stream.js';
import { ensureProjectReplica, type SyncOpenOptions } from '../../store/sync/replica.js';
import { ReplicaRegistry } from '../../store/sync/replica-registry.js';
import { sealPending } from '../../store/sync/sealer.js';
import { canonicalJson } from '../../store/sync/sealer-values.js';
import { checksumText, syncRowMergeText, syncRowValuesText } from '../../store/sync/sync-row.js';
import { markSyntheticStore, NotSyntheticStoreError } from '../../store/sync/synthetic-store.js';
import { type FetchLike, Http } from '../http.js';
import { HandshakeCalls } from '../readable-sync.js';
import { runReadableTrial, type TrialOptions } from '../readable-trial.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
const PROJECT = '0192ffff-7f00-7000-8000-000000016504';
const SHARED = `project:${PROJECT}`;
const PERSONAL = `personal:${PROJECT}:0192ffff-7f00-7000-8000-0000000000aa`;
const EPOCH = '3f2f9c1e-0b7a-4a55-9d59-1f1f4f0a0001';
const API = 'https://nexus.test';
const FILES = 'https://files.test/';

const sha = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
const DOC = 'the text of a document';

type Row = UploadPageItems['rows'][number];
type Body = {
  sha256: string;
  stream: string;
  items: UploadPageItems;
  report: SyncReport;
  replicaId: string;
  files: Array<{ sha256: string }> & string[];
};

/** The server's half of a trial: what it keeps, and what it finds when it compares. */
class StandIn {
  running: { handshakeId: string; replicaId: string } | null = null;
  trials = 0;
  calls: string[] = [];
  /** Lose the answer of this call, counted from 1. The server has done its part. */
  loseAnswer = 0;
  /** The same, but the call never reaches the server. */
  loseRequest = 0;
  /** Answer every page as if its number were taken. */
  alwaysUsed = false;
  pages = new Map<number, string>();
  rows = new Map<string, Row & { stream: string }>();
  files = new Map<string, Uint8Array>();

  readonly fetch: FetchLike = async (input, init) => {
    // Nothing here waits for a timer, so a test timeout could not stop an endless run.
    if (this.calls.length >= 200) throw new Error('too many calls for one test step');
    const method = init?.method ?? 'GET';
    const path = input.replace(API, '').replace(`/v1/projects/${PROJECT}/handshake`, '');
    this.calls.push(`${method} ${path.replace(/\?.*/, '')}`);
    if (this.calls.length === this.loseRequest) throw new TypeError('the request got lost');
    let answer: Response;
    if (input.startsWith(FILES)) {
      if (init?.body instanceof Uint8Array) this.files.set(input.slice(FILES.length), init.body);
      answer = new Response(null, { status: 200 });
    } else {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      answer = this.answer(method, path, body);
    }
    if (this.calls.length === this.loseAnswer) throw new TypeError('the answer got lost');
    return answer;
  };

  /** What a new handshake starts from. */
  forget(): void {
    this.running = null;
    this.pages.clear();
    this.rows.clear();
    this.files.clear();
  }

  private answer(method: string, path: string, body: Body): Response {
    const ok = (data: object) =>
      new Response(JSON.stringify({ success: true, data: { epoch: EPOCH, ...data } }));
    const alive = { state: 'old', remainingMs: 1000 };
    if (method === 'GET') {
      const replicaId = new URLSearchParams(path.slice(1)).get('replicaId');
      const running = this.running && { ...this.running, status: 'trial', remainingMs: 1000 };
      const replica = { replicaId, status: running ? 'trial' : null };
      const none = { compared: [], closedAt: null, base: null };
      return ok({ state: 'old', headSeq: 0, ...none, running, replica });
    }
    if (path === '') {
      const files = new Map(this.files);
      this.forget();
      this.files = files;
      this.trials += 1;
      const handshakeId = `0192ffff-7f00-7000-8000-${String(this.trials).padStart(12, '0')}`;
      this.running = { handshakeId, replicaId: body.replicaId };
      return ok({ handshakeId, state: 'old', headSeq: 0, status: 'trial' });
    }
    if (path.startsWith('/pages/')) {
      const n = Number(path.slice(7));
      expect(sha(canonicalJson(body.items))).toBe(body.sha256);
      const had = this.pages.get(n);
      if (this.alwaysUsed || (had !== undefined && had !== body.sha256)) {
        const error = { code: 'E_CONFLICT', message: 'used', requestId: 'r' };
        const details = { reason: 'page-number-used' };
        return new Response(JSON.stringify({ success: false, error: { ...error, details } }), {
          status: 409,
        });
      }
      this.pages.set(n, body.sha256);
      for (const row of had === undefined ? body.items.rows : [])
        this.rows.set(`${body.stream} ${row.tbl} ${row.uid}`, { stream: body.stream, ...row });
      return ok({ ...alive, duplicate: had !== undefined });
    }
    if (path === '/files') {
      const files = body.files.map(({ sha256 }) =>
        this.files.has(sha256)
          ? { sha256, stored: true }
          : {
              ...{ sha256, stored: false, url: `${FILES}${sha256}`, headers: {} },
              expiresAt: '2026-12-29T12:00:00.000Z',
            },
      );
      return ok({ files });
    }
    if (path === '/files/complete') {
      const files = body.files.map((name) => {
        const bytes = this.files.get(name);
        const status = !bytes ? 'missing' : sha(bytes) === name ? 'stored' : 'different';
        return { sha256: name, status };
      });
      return ok({ files });
    }
    expect(path).toBe('/verify');
    return ok({ ...alive, ...this.compare(body.report) });
  }

  private compare(report: SyncReport) {
    const differences: object[] = [];
    const missingFiles: object[] = [];
    const list = (rows: readonly Row[], text: (r: Row) => string) =>
      sha(checksumText(rows.map((r) => ({ key: r.uid, value: sha(text(r)) }))));
    for (const [stream, { tables }] of Object.entries(report.streams)) {
      const here = [...this.rows.values()].filter((r) => r.stream === stream);
      for (const table of new Set([...Object.keys(tables), ...here.map((r) => r.tbl)])) {
        const all = here.filter((r) => r.tbl === table);
        const live = all.filter((r) => !r.deleted);
        const what = [
          ...(tables[table]?.count === live.length ? [] : ['count']),
          ...(tables[table]?.rows === list(live, (r) => syncRowValuesText(r.data)) ? [] : ['rows']),
          ...(tables[table]?.merge === list(all, syncRowMergeText) ? [] : ['merge']),
        ];
        if (what.length > 0) differences.push({ stream, table, what });
        const lacks = live
          .flatMap((r) => (table === 'docs_attachments' ? [String(r.data.sha256)] : []))
          .filter((name) => !this.files.has(name));
        if (lacks.length > 0)
          missingFiles.push({ stream, table, count: lacks.length, sha256: lacks });
      }
    }
    const pages = this.pages.size;
    const equal = differences.length + missingFiles.length === 0 && pages === report.pages;
    return {
      ...{ status: equal ? 'verified' : 'mismatch', pages, devicePages: report.pages },
      ...{ differences, missingFiles, unchecked: [], proven: false, maySwitch: false },
    };
  }
}

let dir: string;
let path: string;
let db: DatabaseSync;
let open: SyncOpenOptions & { scope: 'project' };
let server: StandIn;

async function reopen(): Promise<void> {
  _resetDualScopeDbCache();
  db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', path));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-readable-trial-'));
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  path = join(dir, 'a', '.cleo', 'cleo.db');
  await createMigratedStore(path);
  await reopen();
  db.prepare(
    `INSERT INTO ${ROW_IDENTITY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(ROW_IDENTITY_RECIPE_KEY, ROW_IDENTITY_RECIPE);
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  const registry = new ReplicaRegistry(join(dir, 'registry.json'), 'dev-a');
  open = { dbPath: path, scope: 'project', mode: 'test', registry };
  ensureProjectReplica(db, open);
  server = new StandIn();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function write(sql: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', null);
  db.exec(sql);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
  const { replicaId: replica } = ensureProjectReplica(db, open);
  const out = sealPending(db, {
    ...{ scope: 'project', replica, now: Date.now, env: {}, allowUnreleased: true },
  });
  expect(out.refused).toBeNull();
}

const task = (n: number): string =>
  `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
   VALUES ('T${n}', 'title ${n}', 'task', 'pending', 'medium', 'u${n}', 'fp-u${n}');`;
const blob = (): string => join(dir, 'a', '.cleo', 'blobs', 'blobs', sha(DOC));

function putBlob(): void {
  mkdirSync(join(blob(), '..'), { recursive: true });
  writeFileSync(blob(), DOC);
}

/** Two tasks, one of them deleted, a private note, and a document with its file. */
function fill(): void {
  write(
    `${task(1)}${task(2)}
     INSERT INTO brain_attention (id, content, scope_kind, scope_id, created_at, uid, birth_fp)
     VALUES ('n1', 'private', 'global', 'x', 1, 'uid-n1', 'fp-n1');
     INSERT INTO docs_attachments (id, sha256, attachment_json, uid)
     VALUES ('att_1', '${sha(DOC)}', '{"kind":"blob"}', 'uid-doc');`,
  );
  write("DELETE FROM tasks_tasks WHERE id = 'T2'");
  putBlob();
}

function trial(over: Partial<TrialOptions> = {}) {
  const http = new Http({ baseUrl: API, token: 't', maxAttempts: 1, fetch: server.fetch });
  return runReadableTrial({
    ...{ db, open, fetch: server.fetch, isMine: () => true },
    calls: new HandshakeCalls(http, PROJECT, { personal: false }),
    streams: { shared: SHARED, personal: PERSONAL },
    ...over,
  });
}

/** Every row of the tables readable sync does not own. */
function everythingElse(): string {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name",
    )
    .all()
    .map((t) => String(t.name))
    .filter((name) => !name.startsWith('_sync_readable_'));
  return JSON.stringify(
    names.map((name) => {
      const rows = db.prepare(`SELECT * FROM "${name}"`);
      rows.setReadBigInts(true);
      return [name, rows.all()];
    }),
    (_key, value) => (typeof value === 'bigint' ? String(value) : value),
  );
}

const unsent = (): number =>
  Number(db.prepare("SELECT count(*) AS n FROM _sync_txn WHERE state = 'sealed'").get()?.n);
const titles = (): unknown[] =>
  db
    .prepare('SELECT title FROM tasks_tasks ORDER BY id')
    .all()
    .map((t) => t.title);

describe('which stores may start one', () => {
  it('refuses a store nobody marked, before any call or write', async () => {
    fill();
    const before = everythingElse();
    await expect(trial()).rejects.toBeInstanceOf(NotSyntheticStoreError);
    expect(server.calls).toEqual([]);
    expect(everythingElse()).toBe(before);
    expect(readReadableStreams(db)).toEqual([]);
  });

  it('marks no store with rows, none outside the temporary folder, and no other file', async () => {
    markSyntheticStore(db, 'project');
    fill();
    expect(() => markSyntheticStore(db, 'project')).toThrow(/had rows in/);
    expect(() => markSyntheticStore(new DatabaseSync(':memory:'), 'project')).toThrow(
      NotSyntheticStoreError,
    );
    const copy = join(dir, 'copy.db');
    db.exec(`VACUUM INTO '${copy}'`);
    const other = new DatabaseSync(copy);
    await expect(trial({ db: other })).rejects.toBeInstanceOf(NotSyntheticStoreError);
    other.close();
    vi.stubEnv('TMPDIR', join(dir, 'cleo'));
    await reopen();
    expect(() => markSyntheticStore(db, 'project')).toThrow(/temporary folder/);
  });

  it('is marked by nothing in the shipped sources', () => {
    const find = ['grep', '-l', '--untracked', 'markSyntheticStore', '--', 'packages'];
    const cwd = resolve(import.meta.dirname, '../../../../..');
    const naming = execFileSync('git', find, { cwd, encoding: 'utf8' }).trim().split('\n');
    expect(naming.filter((name) => !name.includes('/__tests__/'))).toEqual([
      'packages/core/src/store/sync/synthetic-store.ts',
    ]);
  });
});

describe('a trial', () => {
  beforeEach(() => {
    markSyntheticStore(db, 'project');
    fill();
  });

  it('uploads rows and files, compares, and touches nothing else', async () => {
    const before = everythingElse();
    const { comparison, files, leftOut, waiting } = await trial();
    expect(comparison).toMatchObject({ status: 'verified', closedAt: null, differences: [] });
    expect([files, leftOut, waiting]).toEqual([[], {}, {}]);
    expect(Buffer.from(server.files.get(sha(DOC)) ?? []).toString()).toBe(DOC);
    expect(server.rows.get(`${SHARED} tasks_tasks u2`)?.deleted).toBe(true);
    expect(server.rows.has(`${PERSONAL} brain_attention uid-n1`)).toBe(true);
    expect(everythingElse()).toBe(before);
    for (const s of readReadableStreams(db))
      expect(s).toMatchObject({ state: 'trial', comparison: { status: 'verified' } });
  });

  it('sends only what changed the next time, and all of it in another handshake', async () => {
    await trial();
    write("UPDATE tasks_tasks SET title = 'new' WHERE id = 'T1'");
    const { rows } = server;
    server.rows = new Map();
    server.calls = [];
    const again = await trial().catch((err: Error) => err);
    expect(again).toMatchObject({ comparison: { status: 'mismatch' } });
    expect([...server.rows.keys()].filter((key) => key.includes('tasks_tasks'))).toEqual([
      `${SHARED} tasks_tasks u1`,
    ]);
    expect(server.calls.some((call) => call.includes('files'))).toBe(false);
    expect(server.trials).toBe(1);
    server.forget();
    expect((await trial()).comparison.status).toBe('verified');
    expect(server.rows.size).toBe(rows.size);
  });

  it('stops at its limit of readings, and the next run goes on', async () => {
    // One page at a time never gets past the first one, which every reading brings.
    const limits = { pagesPerReading: 1, readingsPerRun: 3 };
    await expect(trial({ limits })).rejects.toThrow(/this run sent its limit/);
    expect(server.calls.filter((call) => call.startsWith('PUT'))).toHaveLength(3);
    expect((await trial()).comparison.status).toBe('verified');
  });

  it('gives up when the server calls every page number used', async () => {
    server.alwaysUsed = true;
    await expect(trial()).rejects.toMatchObject({ details: { reason: 'page-number-used' } });
    expect(server.calls.filter((call) => call.startsWith('PUT'))).toHaveLength(4);
    server.alwaysUsed = false;
    server.forget();
    expect((await trial()).comparison.status).toBe('verified');
  });

  it('goes on after a stop at each local write', async () => {
    const run = StatementSync.prototype.run;
    let at = 0;
    for (let done = false; !done; ) {
      at += 1;
      expect(at).toBeLessThan(200);
      let n = 0;
      const spy = vi.spyOn(StatementSync.prototype, 'run').mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync['run']>
      ) {
        n += 1;
        if (n === at) throw new Error('stopped here');
        return run.apply(this, args);
      });
      const stopped = await trial().catch((err: Error) => err);
      spy.mockRestore();
      if (stopped instanceof Error) expect(stopped.message).toContain('stopped here');
      else done = true;
      await reopen();
      expect((await trial()).comparison.status, `write ${at}`).toBe('verified');
      server.forget();
      server.calls = [];
    }
    expect(at).toBeGreaterThan(20);
  }, 120_000);

  it.each([
    ['answer', 'loseAnswer', false],
    ['answer, while local work goes on', 'loseAnswer', true],
    ['request', 'loseRequest', false],
    ['request, while local work goes on', 'loseRequest', true],
  ] as const)(
    'goes on after each lost %s',
    async (_name, lose, works) => {
      let at = 0;
      for (let done = false; !done; ) {
        at += 1;
        expect(at).toBeLessThan(200);
        server.calls = [];
        server[lose] = at;
        const lost = await trial().catch((err: Error) => err);
        done = server.calls.length < at;
        server[lose] = 0;
        if (lost instanceof Error) expect(lost.message).toContain('got lost');
        if (works) write(`UPDATE tasks_tasks SET title = 'after ${at}' WHERE id = 'T1'`);
        await reopen();
        expect((await trial()).comparison.status, `call ${at}`).toBe('verified');
        server.forget();
      }
      expect(at).toBeGreaterThan(8);
    },
    120_000,
  );

  /** Local reads, writes and unsent work after a comparison that failed, and after a restart. */
  async function workGoesOn(): Promise<void> {
    for (const n of [3, 4]) {
      const before = unsent();
      write(task(n));
      expect(titles()).toContain(`title ${n}`);
      expect(unsent()).toBe(before + 1);
      const [shared] = readReadableStreams(db).filter((s) => s.stream === SHARED);
      expect(shared).toMatchObject({ state: 'trial', comparison: { status: 'mismatch' } });
      await reopen();
    }
  }

  it('names the table of a wrong row, and local work goes on (T15185 AC4)', async () => {
    await trial();
    const key = `${SHARED} tasks_tasks u1`;
    const row = server.rows.get(key);
    if (!row) throw new Error('no row');
    server.rows.set(key, { ...row, data: { ...row.data, title: 'wrong' } });
    const before = everythingElse();
    const { comparison } = await trial();
    expect(comparison.differences).toEqual([
      { stream: SHARED, table: 'tasks_tasks', what: 'rows' },
    ]);
    expect(everythingElse()).toBe(before);
    await workGoesOn();
    // Nothing of the device changed there, so only a new handshake sends the row again.
    expect((await trial()).comparison.status).toBe('verified');
    expect(server.trials).toBe(2);
  });

  it('names the table of a missing file, and local work goes on (T15185 AC5)', async () => {
    rmSync(blob());
    const before = everythingElse();
    const { comparison, files } = await trial();
    expect(comparison.missingFiles).toEqual([
      { stream: SHARED, table: 'docs_attachments', count: 1 },
    ]);
    expect(files).toEqual([{ sha256: sha(DOC), why: 'not-on-this-device' }]);
    expect(everythingElse()).toBe(before);
    await workGoesOn();
    putBlob();
    expect((await trial()).comparison.status).toBe('verified');
    // A file the server lost is offered again in the same handshake.
    server.files.clear();
    expect((await trial()).comparison.status).toBe('mismatch');
    expect((await trial()).comparison.status).toBe('verified');
    expect(server.trials).toBe(1);
  });
});
