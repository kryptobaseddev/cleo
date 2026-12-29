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
import { openSkillsDb } from '../skills-db.js';
import { getDb } from '../sqlite.js';
import { SYNC_CATALOG, syncCatalogTable } from '../sync/merge/sync-catalog.js';
import { stripRulesOf } from '../sync/strip-values.js';
import { deriveSyncCatalog, renderSyncCatalog, rowRoutingOf } from '../sync/sync-catalog-derive.js';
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
        ALTER TABLE conduit_attachment_versions RENAME COLUMN content_hash TO t16535;
        ALTER TABLE tasks_sessions ADD COLUMN t16454_sha256 TEXT;
        CREATE TABLE t16180_new (id TEXT PRIMARY KEY);`);
      const derive = () => deriveSyncCatalog(stores);
      expect(derive).toThrow(/project\.tasks_tasks: unique key \(title\) has no clash answer/);
      expect(derive).toThrow(
        /project\.tasks_sessions: unique index t16180_b is over an expression/,
      );
      expect(derive).toThrow(/project\.docs_attachments: KEY_CLASHES answers \(slug\)/);
      expect(derive).toThrow(/project\.t16180_new: it has no class/);
      expect(derive).toThrow(/project\.tasks_sessions: t16454_sha256 looks like a file's hash/);
      expect(derive).toThrow(
        /project\.conduit_attachment_versions: FILE_COLUMNS names content_hash, which does not travel/,
      );
    } finally {
      stores.project.exec('ROLLBACK TO t16180; RELEASE t16180');
    }
  });

  it('refuses an entry of a row routing it cannot say (T16087)', () => {
    const routing = { column: 'domain', routes: {}, reason: 'a test' };
    const problems: string[] = [];
    const report = (problem: string): void => {
      problems.push(problem);
    };
    expect(rowRoutingOf(routing, report)).toEqual({ column: 'domain', routes: {} });
    expect(problems).toEqual([]);
    const later = { ...routing, unless: 'portable-secret' };
    rowRoutingOf(later, report);
    expect(problems).toEqual([expect.stringContaining('"unless"')]);
  });

  it('says of every value the device leaves out that it does not travel (T16407)', () => {
    const seen: string[] = [];
    const derived = deriveSyncCatalog(stores);
    for (const scope of ['project', 'global'] as const) {
      for (const [table, entry] of Object.entries(derived[scope])) {
        if (entry.sync !== 'rows') continue;
        for (const [column, parts] of stripRulesOf(scope, table) ?? []) {
          seen.push(`${scope}.${table}.${column}`);
          const fact = entry.columns[column];
          if (parts === null) expect(fact).toMatchObject({ class: 'strip', onWire: false });
          else {
            expect(fact?.onWire).toBeUndefined();
            expect(
              fact?.strip?.map((p) => [p.absoluteOnly === true, p.homePaths === true]),
            ).toEqual(parts.map((p) => [p.absoluteOnly, p.homePaths === true]));
          }
        }
      }
    }
    expect(seen).toEqual(
      expect.arrayContaining([
        'project.brain_observations.tree_id',
        'project.tasks_tasks.verification_json',
      ]),
    );
    expect(derived.project.tasks_tasks).toMatchObject({
      columns: {
        verification_json: {
          strip: expect.arrayContaining([
            { path: '$.evidence.*.atoms[*].files[*].resolvedPath' },
            { path: '$.gateResults[*].binding.invocation.cwd', absoluteOnly: true },
          ]),
        },
      },
    });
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

  it.skipIf(UPDATE)('says which tables name a file, and in which column (T16535)', () => {
    const files = (['project', 'global'] as const).flatMap((scope) =>
      Object.entries(SYNC_CATALOG[scope]).flatMap(([name, table]) =>
        table.sync === 'rows' && table.file ? [`${scope}.${name}.${table.file.sha256}`] : [],
      ),
    );
    expect(files).toEqual([
      'project.conduit_attachment_versions.content_hash',
      'project.docs_attachments.sha256',
    ]);
  });
});
