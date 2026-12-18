/**
 * Row-identity gate (T12341, T12897): every syncing table either carries a
 * declared uid or is exempt with a reason, checked on fresh stores.
 *
 * The table set comes from `sqlite_master` of fresh stores built through the
 * runtime path, like Gate A (`table-classification-gate.test.ts`). A table is
 * SYNCING when its Gate A class is portable and it is not a frozen legacy
 * twin. Every syncing table must be either:
 *
 * - declared in `ROW_IDENTITY` (`store/row-identity.ts`), with its uid column,
 *   its uid index (or uid primary key) and every column the declaration names
 *   physically present; or
 * - EXEMPT: listed in `ROW_IDENTITY_EXEMPT` (`store/row-identity-registry.ts`)
 *   with a reason and the task that ends the exemption. An exemption whose
 *   table is declared, absent from the store (unless optional-transient) or no
 *   longer syncing is stale and fails. The exemption count is pinned in
 *   `ROW_IDENTITY_EXEMPT_PINNED` and only shrinks.
 *
 * The same check runs against the classification registry source, with no
 * store, as arch gate 37 (`scripts/lint-row-identity-coverage.mjs`).
 *
 * @task T12341
 * @task T12897
 * @task T15073
 * @epic T12323
 */

import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureGlobalAgentRegistryDb } from '../agent-registry-store.js';
import { bindConduitDomain } from '../conduit-sqlite.js';
import { _resetDualScopeDbCache, openDualScopeDb } from '../dual-scope-db.js';
import { getBrainDb } from '../memory-sqlite.js';
import { getNexusDb } from '../nexus-sqlite.js';
import { ROW_IDENTITY, rowIdentityColumns, UID_COLUMN, uidInsertFeeders } from '../row-identity.js';
import {
  checkRowIdentityCoverage,
  ROW_IDENTITY_EXEMPT,
  ROW_IDENTITY_EXEMPT_NAMES_SHA256,
  ROW_IDENTITY_EXEMPT_PINNED,
} from '../row-identity-registry.js';
import { openSkillsDb } from '../skills-db.js';
import { getDb } from '../sqlite.js';
import { classifyTable, getTableRegistry, isPortableTableClass } from '../table-classification.js';

let testRoot: string;
const stores: Partial<Record<TableScope, DatabaseSync>> = {};

function tablesOf(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

/** Portable, non-frozen tables of a store. */
function syncingTables(scope: TableScope, db: DatabaseSync): string[] {
  return tablesOf(db).filter((table) => {
    const c = classifyTable(scope, table);
    if (c.kind === 'entry')
      return isPortableTableClass(c.class) && c.entry.status !== 'frozen-legacy';
    if (c.kind === 'pattern') return isPortableTableClass(c.class);
    return false;
  });
}

/**
 * Every table from which a write can reach an INSERT into an identity table,
 * found by brute force over the live schema: a trigger on table A whose body
 * writes table B (any of INSERT, REPLACE, UPDATE, DELETE) is an edge A -> B,
 * and so is a foreign-key action from parent A onto child B. The sink is an
 * INSERT or REPLACE into an identity table. Independent of the parser in
 * `uidInsertFeeders`: it reads each trigger's whole body word by word.
 */
function reachingTables(db: DatabaseSync, identity: Set<string>): Set<string> {
  const writes = new Map<string, Set<string>>();
  const inserts = new Map<string, Set<string>>();
  const edge = (m: Map<string, Set<string>>, from: string, to: string) => {
    const set = m.get(from) ?? new Set<string>();
    set.add(to);
    m.set(from, set);
  };
  const triggers = db
    .prepare("SELECT tbl_name AS t, sql FROM main.sqlite_master WHERE type = 'trigger'")
    .all() as Array<{ t: string; sql: string }>;
  for (const { t, sql } of triggers) {
    const body = sql.slice(sql.search(/\bBEGIN\b/i));
    const words = body
      .replace(/["`[\]]/g, ' ')
      .split(/[\s(),;]+/)
      .map((w) => w.toLowerCase());
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let target: string | undefined;
      let adds = false;
      if (
        w === 'into' &&
        /^(insert|replace|or|abort|fail|ignore|rollback)$/.test(words[i - 1] ?? '')
      ) {
        target = words[i + 1];
        adds = true;
      } else if (w === 'update' && words[i + 1] !== 'of' && words[i + 1] !== 'set') {
        target = words[i + 1] === 'or' ? words[i + 3] : words[i + 1];
      } else if (w === 'from' && words[i - 1] === 'delete') {
        target = words[i + 1];
      }
      if (!target) continue;
      target = target.replace(/^main\./, '');
      edge(writes, t.toLowerCase(), target);
      if (adds) edge(inserts, t.toLowerCase(), target);
    }
  }
  const fks = db
    .prepare(
      'SELECT m.name AS child, f."table" AS parent, f.on_delete AS d, f.on_update AS u FROM main.sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type = \'table\'',
    )
    .all() as Array<{ child: string; parent: string; d: string; u: string }>;
  for (const f of fks) {
    if (/CASCADE|SET NULL|SET DEFAULT/i.test(`${f.d} ${f.u}`)) {
      edge(writes, f.parent.toLowerCase(), f.child.toLowerCase());
    }
  }
  const reaching = new Set<string>();
  for (const [from, to] of inserts) if ([...to].some((x) => identity.has(x))) reaching.add(from);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [from, to] of writes) {
      if (!reaching.has(from) && [...to].some((x) => reaching.has(x))) {
        reaching.add(from);
        grew = true;
      }
    }
  }
  return reaching;
}

function store(scope: TableScope): DatabaseSync {
  const db = stores[scope];
  if (!db) throw new Error(`no ${scope} store`);
  return db;
}

beforeAll(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  testRoot = join(
    tmpdir(),
    `row-identity-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const projectDir = join(testRoot, 'project');
  mkdirSync(join(projectDir, '.cleo'), { recursive: true });
  const globalDir = join(testRoot, 'cleo');
  mkdirSync(globalDir, { recursive: true });
  vi.stubEnv('CLEO_HOME', globalDir);

  const project = await openDualScopeDb('project', projectDir);
  await getDb(projectDir);
  await getBrainDb(projectDir);
  await getNexusDb(projectDir);
  await bindConduitDomain(projectDir);
  stores.project = project.db.$client;

  const global = await openDualScopeDb('global');
  await ensureGlobalAgentRegistryDb();
  await openSkillsDb();
  stores.global = global.db.$client;
}, 300_000);

afterAll(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(testRoot, { recursive: true, force: true });
});

describe.each(['project', 'global'] as const)('row identity: %s store', (scope) => {
  it('every table whose writes can insert into an identity table arms the uid triggers (T15073)', () => {
    const db = store(scope);
    const identity = new Set(ROW_IDENTITY[scope].map((s) => s.table.toLowerCase()));
    const missed = (): string[] => {
      const feeders = uidInsertFeeders(scope, (sql) => db.prepare(sql));
      return [...reachingTables(db, identity)].filter((t) => !feeders.has(t)).sort();
    };
    expect(missed()).toEqual([]);
    // Planted chains of each shape, rolled back: the check must see them all.
    const sink = ROW_IDENTITY[scope][0]?.table as string;
    db.exec('SAVEPOINT t15073_chains');
    try {
      db.exec(`CREATE TABLE t15073_head (id INTEGER PRIMARY KEY);
        CREATE TABLE t15073_mid (id INTEGER PRIMARY KEY);
        CREATE TABLE t15073_del (id INTEGER PRIMARY KEY);
        CREATE TABLE t15073_parent (id INTEGER PRIMARY KEY);
        CREATE TABLE t15073_child (id INTEGER PRIMARY KEY,
          p INTEGER REFERENCES t15073_parent(id) ON DELETE CASCADE);
        CREATE TRIGGER t15073_mid_up AFTER UPDATE ON t15073_mid BEGIN
          INSERT OR IGNORE INTO ${sink} SELECT * FROM ${sink} WHERE 0; END;
        CREATE TRIGGER t15073_head_up AFTER UPDATE ON t15073_head BEGIN
          UPDATE t15073_mid SET id = id; END;
        CREATE TRIGGER t15073_del_rm AFTER DELETE ON t15073_del BEGIN
          DELETE FROM t15073_mid WHERE id = OLD.id; END;
        CREATE TRIGGER t15073_child_rm AFTER DELETE ON t15073_child BEGIN
          UPDATE t15073_mid SET id = id; END;`);
      const reaching = reachingTables(db, identity);
      for (const t of [
        't15073_head',
        't15073_mid',
        't15073_del',
        't15073_child',
        't15073_parent',
      ]) {
        expect(reaching.has(t), t).toBe(true);
      }
      expect(missed()).toEqual([]);
    } finally {
      db.exec('ROLLBACK TO t15073_chains; RELEASE t15073_chains');
    }
  });

  it('declares only syncing tables that exist', () => {
    const syncing = new Set(syncingTables(scope, store(scope)));
    for (const spec of ROW_IDENTITY[scope]) {
      expect(syncing.has(spec.table), `${spec.table} is not a syncing table of this store`).toBe(
        true,
      );
    }
  });

  it('every declared table has its uid, its uid index and every declared column', () => {
    const db = store(scope);
    for (const spec of ROW_IDENTITY[scope]) {
      const cols = db.prepare('SELECT name, pk FROM pragma_table_info(?)').all(spec.table) as {
        name: string;
        pk: number;
      }[];
      const names = new Set(cols.map((c) => c.name));
      const named = [
        ...rowIdentityColumns(scope, spec.table),
        ...spec.key,
        ...(spec.birth ? [spec.birth] : []),
        ...(spec.content ?? []),
        ...[...(spec.owners ?? []), ...(spec.keyRefs ?? []), ...(spec.refs ?? [])].map(
          (r) => r.column,
        ),
        ...(spec.jsonArrayRefs ?? []).map((r) => r.column),
        ...(spec.storedRefUids ?? []).map((r) => r.from),
      ];
      for (const column of named) expect(names, `${spec.table}.${column}`).toContain(column);
      const uidIsPk = cols.some((c) => c.name === UID_COLUMN && c.pk > 0);
      const uniqueOnUid = (
        db.prepare('SELECT name, "unique" AS u FROM pragma_index_list(?)').all(spec.table) as {
          name: string;
          u: number;
        }[]
      ).some(
        (ix) =>
          ix.u === 1 &&
          (db.prepare('SELECT name FROM pragma_index_info(?)').all(ix.name) as { name: string }[])
            .map((c) => c.name)
            .join(',') === UID_COLUMN,
      );
      expect(uidIsPk || uniqueOnUid, `${spec.table}: uid must be unique`).toBe(true);
    }
  });

  it('every syncing table is declared or exempt, and no exemption is stale', () => {
    const declared = ROW_IDENTITY[scope].map((s) => s.table);
    const exempt = ROW_IDENTITY_EXEMPT[scope];
    // A fresh store leaves out optional-transient tables; their exemptions
    // stay valid while the registry still classifies them as syncing.
    const mayBeAbsent = Object.entries(getTableRegistry(scope).tables)
      .filter(([, e]) => e.status === 'optional-transient' && isPortableTableClass(e.class))
      .map(([table]) => table);
    const problems = checkRowIdentityCoverage({
      syncing: syncingTables(scope, store(scope)),
      declared,
      exempt,
      pinned: ROW_IDENTITY_EXEMPT_PINNED[scope],
      pinnedDigest: ROW_IDENTITY_EXEMPT_NAMES_SHA256[scope],
      mayBeAbsent,
    });
    console.log(
      `[row-identity] ${scope}: ${declared.length} declared, ${Object.keys(exempt).length} exempt`,
    );
    expect(problems.map((p) => p.message)).toEqual([]);
  });
});
