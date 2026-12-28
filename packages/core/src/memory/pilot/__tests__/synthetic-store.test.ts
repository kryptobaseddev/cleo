/**
 * The synthetic stores of the AKB memory pilot: full, repeatable, private and
 * never written over anything (T16116).
 *
 * @task T16116
 * @epic T14723
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readVerifiedBlobBytes } from '../../../store/blob-keep.js';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { loadSqliteVecExtension } from '../../../store/sqlite-native.js';
import { memoryRowStays, memoryTablePlan } from '../table-plan.js';
import {
  buildSyntheticStores,
  emptyPlannedTables,
  type SyntheticRow,
  type SyntheticStores,
} from './synthetic-store.js';

const SCOPES = ['project', 'global'] as const;
const MEMORY = [
  ['brain_decisions', 'decision'],
  ['brain_patterns', 'pattern'],
  ['brain_learnings', 'insight'],
  ['brain_observations', 'narrative'],
] as const;

type Found = Record<string, unknown>;

let root: string;
let first: SyntheticStores;

const emptyDir = (): string => mkdtempSync(join(root, 'stores-'));

function withStore<T>(path: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function named(stores: SyntheticStores, scope: TableScope, name: string): SyntheticRow {
  const row = stores.named[scope].get(name);
  if (!row) throw new Error(`no synthetic row ${name} in the ${scope} store`);
  return row;
}

/** The stored row a named row became, or undefined when the store has none. */
function find(db: DatabaseSync, row: SyntheticRow): Found | undefined {
  const where = Object.keys(row.key).map((column) => `"${column}" = ?`);
  return db
    .prepare(`SELECT * FROM "${row.table}" WHERE ${where.join(' AND ')}`)
    .get(...Object.values(row.key)) as Found | undefined;
}

function stored(scope: TableScope, name: string): Found {
  const row = named(first, scope, name);
  const found = withStore(first.paths[scope], (db) => find(db, row));
  if (!found) throw new Error(`${name} is not in the ${scope} store`);
  return found;
}

/** Every row of every table the builder writes, blobs as hex. */
function dump(stores: SyntheticStores, scope: TableScope): Record<string, string[]> {
  const tables = new Set([...stores.named[scope].values()].map(({ table }) => table));
  return withStore(stores.paths[scope], (db) =>
    Object.fromEntries(
      [...tables].sort().map((table) => {
        const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Found[];
        const own =
          // The opener keeps its own markers there.
          table === 'brain_schema_meta'
            ? rows.filter((row) => String(row['key']).startsWith('synthetic-'))
            : rows;
        const text = own.map((row) =>
          JSON.stringify(row, (_, value: unknown) =>
            value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
          ),
        );
        return [table, text.sort()];
      }),
    ),
  );
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'akb-synthetic-'));
  first = await buildSyntheticStores({ dir: emptyDir(), seed: 7, rows: 50 });
}, 300_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

describe('synthetic memory stores', () => {
  it.each(SCOPES)('%s: fills every planned table, and notices one left empty', (scope) => {
    const db = new DatabaseSync(first.paths[scope], { allowExtension: true });
    // Where the build had the vector extension, its table needs it to be read.
    loadSqliteVecExtension(db);
    try {
      expect(emptyPlannedTables(db, scope)).toEqual([]);
      db.exec('BEGIN; DELETE FROM brain_modulators');
      expect(emptyPlannedTables(db, scope)).toEqual(['brain_modulators']);
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  });

  it.each(SCOPES)('%s: holds every named row, and none of the deleted ones', (scope) => {
    withStore(first.paths[scope], (db) => {
      for (const [name, row] of first.named[scope]) {
        const found = find(db, row);
        if (row.deleted) expect(found, name).toBeUndefined();
        else expect(found, name).toMatchObject(row.key);
        expect(db.prepare(`PRAGMA foreign_key_check("${row.table}")`).all(), name).toEqual([]);
      }
    });
  });

  it.each(SCOPES)('%s: adds the asked number of memories', (scope) => {
    const count = MEMORY.reduce(
      (sum, [table]) =>
        sum +
        withStore(first.paths[scope], (db) => db.prepare(`SELECT id FROM ${table}`).all().length),
      0,
    );
    const own = [...first.named[scope].values()].filter(
      ({ table, deleted }) => !deleted && MEMORY.some(([memory]) => memory === table),
    );
    expect(count).toBe(own.length + 50);
  });

  it.each(MEMORY)('%s: has the awkward memories, in both scopes', (table, text) => {
    for (const scope of SCOPES) {
      const row = (name: string): Found => stored(scope, `${table}:${name}`);
      expect(row('current')).toMatchObject({ peer_scope: 'project', invalid_at: null });
      expect(row('private')).toMatchObject({ peer_id: 'synthetic-peer', peer_scope: 'peer' });
      expect(row('ended')['invalid_at']).not.toBeNull();
      expect(row('superseded-first')['invalid_at']).not.toBeNull();
      expect(row('superseded-second')['invalid_at']).not.toBeNull();
      expect(row('superseded-last')['invalid_at']).toBeNull();
      expect(row('null-quality')['quality_score']).toBeNull();
      expect(row('empty-text')[text]).toBe('');
      expect(String(row('long-text')[text]).length).toBeGreaterThan(100_000);
      expect(row('non-ascii')[text]).toMatch(/\u4e2d\u6587.*\u{1f9ea}$/u);
      expect(row('crlf')[text]).toMatch(/\r\nsecond line\r\n$/);
      expect(row('same-text-a')[text]).toBe(row('same-text-b')[text]);
      expect(row('same-text-a')['id']).not.toBe(row('same-text-b')['id']);
      const birth = table === 'brain_patterns' ? 'extracted_at' : 'created_at';
      expect(row('date-sqlite')[birth]).toMatch(/^[\d-]{10} [\d:]{8}$/);
      expect(row('date-iso')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}Z$/);
      expect(row('date-iso-millis')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}\.123Z$/);
      expect(row('date-offset')[birth]).toMatch(/^[\d-]{10}T[\d:]{8}\+02:00$/);
    }
    const [project, global] = SCOPES.map((scope) => stored(scope, `${table}:same-id`));
    expect(project?.['id']).toBe(global?.['id']);
    expect(project?.[text]).not.toBe(global?.[text]);
  });

  it('shares no id between the scopes except the planned one', () => {
    for (const [table] of MEMORY) {
      const [project, global] = SCOPES.map((scope) =>
        withStore(first.paths[scope], (db) =>
          db
            .prepare(`SELECT id FROM ${table}`)
            .all()
            .map((row) => row['id']),
        ),
      );
      const shared = project?.filter((id) => global?.includes(id));
      expect(shared, table).toEqual([stored('project', `${table}:same-id`)['id']]);
    }
  });

  it.each(SCOPES)('%s: has a chain, a missing link end and a learned edge', (scope) => {
    const [oldest, middle, newest] = ['first', 'second', 'last'].map((step) =>
      stored(scope, `brain_decisions:superseded-${step}`),
    );
    expect(oldest?.['superseded_by']).toBe(middle?.['id']);
    expect(middle).toMatchObject({ supersedes: oldest?.['id'], superseded_by: newest?.['id'] });
    expect(newest).toMatchObject({ supersedes: middle?.['id'], superseded_by: null });

    const nodes = withStore(first.paths[scope], (db) =>
      db
        .prepare('SELECT id FROM brain_page_nodes WHERE id = ?')
        .all(String(stored(scope, 'brain_page_edges:missing-end')['to_id'])),
    );
    expect(nodes).toEqual([]);
    const plan = memoryTablePlan(scope, 'brain_page_edges');
    if (!plan) throw new Error('brain_page_edges has no plan');
    const stays = (name: string): boolean =>
      memoryRowStays(plan, named(first, scope, `brain_page_edges:${name}`).inserted);
    expect(stays('learned')).toBe(true);
    expect(stays('current')).toBe(false);
  });

  it('has a document whose bytes match its digest and whose body links to another', () => {
    const row = stored('project', 'docs_attachments:current');
    const digest = String(row['sha256']);
    const bytes = readVerifiedBlobBytes(join(first.projectDir, '.cleo'), digest);
    if (!bytes) throw new Error('the document has no bytes');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(digest);

    const link = stored('project', 'docs_wikilinks:body-link');
    expect(link['from_slug']).toBe(row['slug']);
    expect(link['to_slug']).toBe(stored('project', 'docs_attachments:ended')['slug']);
    expect(bytes.toString('utf8')).toContain(`[[${link['to_slug']}]]`);
    expect(stored('project', 'docs_wikilinks:missing-end')['relation']).toBe('links-to');

    const plan = memoryTablePlan('project', 'docs_wikilinks');
    if (!plan) throw new Error('docs_wikilinks has no plan');
    const all = withStore(first.paths.project, (db) =>
      db.prepare('SELECT relation FROM docs_wikilinks').all(),
    ) as Array<{ relation: string }>;
    // Both kinds are there: links that are carried, and links that are rebuilt.
    expect(all.filter((edge) => !memoryRowStays(plan, edge))).toHaveLength(2);
    expect(all.length).toBeGreaterThan(2);
  });

  it('has a manifest date of every form that is written, and one id in both tables', () => {
    for (const table of ['docs_pipeline_manifest', 'pipeline_manifest']) {
      const date = (name: string): unknown => stored('project', `${table}:${name}`)['created_at'];
      expect(date('date-appended-day')).toBe('2026-01-02 00:00:00');
      expect(date('date-appended-instant')).toBe('2026-01-02T03:04:05.000Z 00:00:00');
      expect(date('date-ingested')).toBe('2026-01-02T03:04:05.678Z');
      expect(date('date-default')).toBe('2026-01-02 03:04:05');
    }
    expect(stored('project', 'pipeline_manifest:current')['id']).toBe(
      stored('project', 'docs_pipeline_manifest:current')['id'],
    );
  });

  it('has a session narrative that must not be carried', () => {
    expect(stored('project', 'session_narrative:current')['narrative']).not.toBe('');
    expect(memoryTablePlan('project', 'session_narrative')?.home).toBe('sqlite');
  });

  it('gives the same rows for the same seed, and others for another', async () => {
    const again = await buildSyntheticStores({ dir: emptyDir(), seed: 7, rows: 50 });
    const other = await buildSyntheticStores({ dir: emptyDir(), seed: 8, rows: 50 });
    for (const scope of SCOPES) {
      expect(dump(again, scope)).toEqual(dump(first, scope));
      expect(dump(other, scope)).not.toEqual(dump(first, scope));
    }
  }, 300_000);

  it.each(SCOPES)('%s: holds no home path, no address and no time of the run', (scope) => {
    const text = JSON.stringify(dump(first, scope));
    expect(text).not.toMatch(/\/(Users|home|var|private|tmp)\//);
    expect(text).not.toContain(homedir());
    expect(text).not.toMatch(/\w@\w/);
    // Every date written is from January 2026; a column default would be today.
    const dates = text.match(/\b20\d\d-\d\d-\d\d/g) ?? [];
    expect(dates.length).toBeGreaterThan(100);
    expect(dates.filter((date) => !date.startsWith('2026-01-'))).toEqual([]);
  });
});

describe('where synthetic stores may be written', () => {
  const build = (dir: string): Promise<SyntheticStores> =>
    buildSyntheticStores({ dir, seed: 1, rows: 0 });

  /** A directory with a file that looks like a CLEO store. */
  function existingStore(): { dir: string; path: string; bytes: Buffer } {
    const dir = emptyDir();
    const path = join(dir, 'cleo.db');
    const bytes = Buffer.from('SQLite format 3\0 the only copy');
    writeFileSync(path, bytes);
    return { dir, path, bytes };
  }

  it('refuses a directory that holds a store', async () => {
    const { dir, path, bytes } = existingStore();
    await expect(build(dir)).rejects.toThrow(/empty directory/);
    expect(readdirSync(dir)).toEqual(['cleo.db']);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('refuses a directory that holds a link to a store', async () => {
    const { path, bytes } = existingStore();
    const dir = emptyDir();
    symlinkSync(path, join(dir, 'cleo.db'));
    await expect(build(dir)).rejects.toThrow(/empty directory/);
    expect(readdirSync(dir)).toEqual(['cleo.db']);
    expect(readFileSync(path)).toEqual(bytes);
  });

  it('refuses a link, even to an empty directory and with a trailing slash', async () => {
    const store = existingStore();
    const target = emptyDir();
    for (const [name, to] of [
      ['to-store', store.dir],
      ['to-empty', target],
    ] as const) {
      const link = join(emptyDir(), name);
      symlinkSync(to, link);
      await expect(build(link)).rejects.toThrow(/not a link/);
      await expect(build(`${link}/`)).rejects.toThrow(/not a link/);
    }
    expect(readdirSync(target)).toEqual([]);
    expect(readFileSync(store.path)).toEqual(store.bytes);
  });

  it('refuses a store file and a directory that does not exist', async () => {
    const { path, bytes } = existingStore();
    await expect(build(path)).rejects.toThrow(/existing directory/);
    expect(readFileSync(path)).toEqual(bytes);
    const missing = join(emptyDir(), 'missing');
    await expect(build(missing)).rejects.toThrow(/existing directory/);
    expect(existsSync(missing)).toBe(false);
  });

  it('ignores an environment that names another store', async () => {
    const live = join(emptyDir(), '.cleo');
    mkdirSync(live);
    vi.stubEnv('CLEO_DIR', live);
    vi.stubEnv('CLEO_ROOT', join(live, '..'));
    const stores = await build(emptyDir());
    expect(existsSync(stores.paths.project)).toBe(true);
    expect(readdirSync(live)).toEqual([]);
  }, 300_000);
});
