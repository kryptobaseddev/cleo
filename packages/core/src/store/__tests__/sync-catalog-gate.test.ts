/**
 * The synced-table catalog matches the schema (T16180).
 *
 * `store/sync/merge/sync-catalog.generated.ts` is derived from the registries
 * and from fresh stores, built the way the runtime builds them. A migration or
 * a registry change that alters a synced table fails here until the file is
 * written again. Review the diff: Cleo Nexus decides pushes with it. From
 * packages/core:
 *
 *     CLEO_TEST_UPDATE_SYNC_CATALOG=1 pnpm vitest run \
 *       src/store/__tests__/sync-catalog-gate.test.ts
 *
 * @task T16180
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
import { storedApprovalToken } from '../schema/schema-utils.js';
import { openSkillsDb } from '../skills-db.js';
import { getDb } from '../sqlite.js';
import { SYNC_CATALOG, syncCatalogTable } from '../sync/merge/sync-catalog.js';
import { deriveSyncCatalog, renderSyncCatalog } from '../sync/sync-catalog-derive.js';
import { DOCS_UNIQUE_INDEXES } from '../twin-collapse.js';

const GENERATED = join(import.meta.dirname, '../sync/merge/sync-catalog.generated.ts');
const UPDATE = process.env.CLEO_TEST_UPDATE_SYNC_CATALOG === '1';
const COMMAND =
  'CLEO_TEST_UPDATE_SYNC_CATALOG=1 pnpm vitest run src/store/__tests__/sync-catalog-gate.test.ts';

let testRoot: string;
let stores: Record<TableScope, DatabaseSync>;

beforeAll(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  testRoot = join(
    tmpdir(),
    `sync-catalog-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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
  const global = await openDualScopeDb('global');
  await ensureGlobalAgentRegistryDb();
  await openSkillsDb();
  stores = { project: project.db.$client, global: global.db.$client };
  // No migration creates these: the twin collapse does, on a store it merges.
  for (const { name, on } of DOCS_UNIQUE_INDEXES) {
    stores.project.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "${name}" ON docs_attachments ${on}`);
  }
}, 300_000);

afterAll(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(testRoot, { recursive: true, force: true });
});

describe('sync catalog', () => {
  it('is the catalog of the migrated stores', () => {
    const derived = deriveSyncCatalog(stores);
    if (UPDATE) {
      writeFileSync(GENERATED, renderSyncCatalog(derived));
      return;
    }
    expect(SYNC_CATALOG, `stale. From packages/core run: ${COMMAND}`).toEqual(derived);
  });

  it('names every synced table and unique key it has no answer for', () => {
    stores.project.exec('SAVEPOINT t16180');
    try {
      stores.project.exec(`CREATE UNIQUE INDEX t16180_a ON tasks_tasks (title);
        CREATE UNIQUE INDEX t16180_b ON tasks_sessions (lower(name));
        DROP INDEX uniq_docs_attachments_slug;
        CREATE TABLE t16180_new (id TEXT PRIMARY KEY);`);
      const derive = () => deriveSyncCatalog(stores);
      expect(derive).toThrow(/project\.tasks_tasks: unique key \(title\) has no clash answer/);
      expect(derive).toThrow(
        /project\.tasks_sessions: unique index t16180_b is over an expression/,
      );
      expect(derive).toThrow(/project\.docs_attachments: KEY_CLASHES answers \(slug\)/);
      expect(derive).toThrow(/project\.t16180_new: it has no class/);
    } finally {
      stores.project.exec('ROLLBACK TO t16180; RELEASE t16180');
    }
  });

  /** A secret column whose row travels: what the store keeps instead of the secret (T16404). */
  const STORED_AS_HASH: Readonly<Record<string, (secret: string) => string>> = {
    'tasks_playbook_approvals.token': storedApprovalToken,
  };

  it.skipIf(UPDATE)('sends no secret column of a row, or only its hash (T16404)', () => {
    const travels = Object.values(SYNC_CATALOG).flatMap((tables) =>
      Object.entries(tables).flatMap(([table, t]) =>
        t.sync === 'rows'
          ? Object.entries(t.columns)
              .filter(([, c]) => c.class === 'portable-secret' && c.onWire !== false)
              .map(([column]) => `${table}.${column}`)
          : [],
      ),
    );
    expect(
      travels.sort(),
      'a secret column travels with its row: keep it off the wire, or store its hash',
    ).toEqual(Object.keys(STORED_AS_HASH).sort());
    for (const secret of [
      `v2:${'0a'.repeat(16)}`,
      'b'.repeat(32),
      `resume:v2:${'c'.repeat(32)}:1`,
    ]) {
      for (const [column, stored] of Object.entries(STORED_AS_HASH)) {
        const value = stored(secret);
        expect(value, column).not.toContain(/[0-9a-f]{32}/.exec(secret)?.[0]);
        expect(value, column).toMatch(/sha256:[0-9a-f]{64}/);
        expect(stored(value), column).toBe(value);
      }
    }
  });

  it.skipIf(UPDATE)('looks a table up by scope and name', () => {
    expect(syncCatalogTable('project', 'tasks_tasks')).toMatchObject({
      sync: 'rows',
      class: 'portable-project',
      identity: { kind: 'minted', displayId: { column: 'id', prefix: 'T', width: 3 } },
      columns: { claimed_by_session: { class: 'local-only', onWire: false } },
      onParentDelete: 'conflict',
    });
    expect(syncCatalogTable('global', 'accounts')).toMatchObject({
      sync: 'sealed',
      class: 'portable-secret',
      columnClasses: expect.arrayContaining([{ column: 'secret_enc', class: 'portable-secret' }]),
    });
    // A secret column is named also where the table is not sent.
    expect(
      Object.values(SYNC_CATALOG.project)
        .concat(Object.values(SYNC_CATALOG.global))
        .some(
          (t) =>
            t.sync === 'not-sent' && t.columnClasses?.some((c) => c.class === 'portable-secret'),
        ),
    ).toBe(true);
    expect(syncCatalogTable('global', 'tasks_tasks')).toBeUndefined();
    expect(syncCatalogTable('project', 'constructor')).toBeUndefined();
  });
});
