/**
 * Derives the synced-table catalog (`merge/sync-catalog.generated.ts`, T16180)
 * from the registries and two migrated stores.
 *
 * Nothing at run time loads this module. `__tests__/sync-catalog-gate.test.ts`
 * runs it against fresh stores: it fails when the committed file is stale, and
 * writes the file when asked to.
 *
 * @module store/sync/sync-catalog-derive
 * @task T16180
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  RowIdentitySpec,
  RowRouting,
  TableRegistryEntry,
  TableScope,
} from '@cleocode/contracts';
import {
  DISPLAY_KEYS,
  ROW_IDENTITY_EXEMPT,
  rowIdentitySpec,
  UID_COLUMN,
} from '../row-identity-registry.js';
import { classifyTable, HOME_PATH_KEPT, isPortableTableClass } from '../table-classification.js';
import { syncSetChildKeys } from './apply/fk.js';
import { ON_REMOTE_PARENT_DELETE } from './apply/parent-delete.js';
import { type CaptureTableDef, captureTableDef, syncSetTables } from './capture.js';
import type {
  SyncCatalog,
  SyncCatalogTable,
  SyncColumn,
  SyncColumnClass,
  SyncForeignKey,
  SyncIdentity,
  SyncKeyClash,
  SyncReference,
  SyncRowsTable,
  SyncStripPart,
  SyncUniqueKey,
} from './merge/sync-catalog.js';
import { SEALED_SECRET_TABLES } from './sealer.js';

/**
 * The clash answer of each unique key the identity registry does not settle:
 * table, then the key's columns in index order. A device voids the op that
 * breaks one of these (a `guard` conflict), so the answer is `refuse` unless a
 * comment says otherwise. A new unique key fails the derivation until it is
 * answered here, and so does an answer whose key is gone.
 */
const KEY_CLASHES: Readonly<
  Record<TableScope, Readonly<Record<string, Readonly<Record<string, SyncKeyClash>>>>>
> = {
  project: {
    tasks_tasks: { idempotency_key: 'refuse' },
    tasks_task_acceptance_criteria: {
      'task_id,ordinal': 'park',
      'task_id,source_key': 'refuse',
    },
    tasks_evidence_ac_bindings: { 'evidence_atom_id,ac_id,binding_type': 'refuse' },
    tasks_audit_log: { 'project_hash,domain,operation,idempotency_key': 'refuse' },
    tasks_playbook_approvals: { token: 'refuse' },
    tasks_task_operation_results: { grant_jti: 'refuse' },
    tasks_goal_wait: { 'goal_slug,run_id': 'refuse' },
    tasks_goal_wait_outcome: { 'wait_id,generation': 'refuse' },
    brain_observations: { idempotency_key: 'refuse' },
    // Two computers read the same session file: the second row is held, as the applier does today.
    brain_transcript_events: { 'session_id,seq': 'refuse' },
    // The applier renames the row with the greater uid (yieldDocSlug, T12919).
    docs_attachments: { slug: 'suffix-uid' },
  },
  global: {
    brain_observations: { idempotency_key: 'refuse' },
  },
};

/**
 * The column with the sha256 of a body in the blob store
 * (`.cleo/blobs/blobs/<sha256>`), for each table whose rows name one. Other
 * hash columns only compare: what a publication last wrote, a stored row's text.
 */
export const FILE_COLUMNS: Readonly<Record<TableScope, Readonly<Record<string, string>>>> = {
  project: {
    docs_attachments: 'sha256',
    // Every version of a document. Its readers resolve the body by this hash (T14329).
    conduit_attachment_versions: 'content_hash',
  },
  global: {},
};

/** A column whose name reads like the hash of something (T16454). */
const HASH_NAME = /sha|hash|digest|checksum/;

/** Synced columns with a hash that names no body in the blob store: `column` in any table, or `table.column`. */
const NOT_A_FILE: ReadonlySet<string> = new Set([
  // Git commits.
  'commit_sha',
  'head_sha',
  'merge_commit_sha',
  'parent_shas',
  'short_sha',
  'tasks_commits.sha',
  // The project a row belongs to.
  'project_hash',
  // The text of a row, to find the same text again.
  'brain_decisions.content_hash',
  'brain_learnings.content_hash',
  'brain_observations.content_hash',
  'brain_page_nodes.content_hash',
  'brain_patterns.content_hash',
  'tasks_task_acceptance_criteria.content_hash',
  'tasks_evidence_ac_bindings.ac_text_hash',
  'tasks_saved_records.digest',
  // What was sent, received or run.
  'tasks_token_usage.request_hash',
  'tasks_token_usage.response_hash',
  'tasks_playbook_runs.playbook_hash',
  'agent_registry_agents.cant_sha256',
  // A shell row: its versions name the bodies.
  'conduit_attachments.content_hash',
  // Bodies that another table's row names.
  'conduit_doc_migration_ledger.legacy_sha256',
  'docs_publications.last_blob_sha',
]);

interface ColumnRow {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

/** Collects what the catalog cannot answer, so one run names all of it. */
type Report = (problem: string) => void;

function tableInfo(db: DatabaseSync, table: string): ColumnRow[] {
  return db
    .prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid')
    .all(table) as unknown as ColumnRow[];
}

/** The mark of a class the owner has not ruled on. */
const provisionalOf = (entry: TableRegistryEntry | undefined): { provisional?: true } =>
  entry?.status === 'needs-owner-call' ? { provisional: true } : {};

/** The column classes of a table that is listed without its columns. */
function columnClassesOf(entry: TableRegistryEntry | undefined): {
  columnClasses?: readonly SyncColumnClass[];
} {
  if (!entry?.columns?.length) return {};
  return {
    columnClasses: entry.columns.map((o) => ({
      column: o.column,
      class: o.class,
      ...(o.jsonPath ? { jsonPath: o.jsonPath } : {}),
    })),
  };
}

function columnsOf(
  scope: TableScope,
  def: CaptureTableDef,
  spec: RowIdentitySpec,
  info: readonly ColumnRow[],
  report: Report,
): Record<string, SyncColumn> {
  const cls = classifyTable(scope, def.table);
  const overrides = cls.kind === 'entry' ? (cls.entry.columns ?? []) : [];
  const unsent = new Set([
    ...(def.localOnly ?? []),
    ...(SEALED_SECRET_TABLES.has(def.table) ? [] : def.secret),
    ...(spec.storedRefUids ?? []).map((r) => r.from),
  ]);
  return Object.fromEntries(
    info.map((c) => {
      const own = overrides.filter((o) => o.column === c.name);
      const whole = own.find((o) => o.jsonPath === undefined);
      const strip: SyncStripPart[] = own.flatMap(
        ({ class: partClass, jsonPath: path, absoluteOnly, homePaths }) => {
          if (path === undefined) return [];
          if (partClass !== 'strip')
            report(`${c.name} ${path}: only a strip part has a catalog form`);
          return [
            {
              path,
              ...(absoluteOnly ? { absoluteOnly } : {}),
              ...(homePaths ? { homePaths } : {}),
            },
          ];
        },
      );
      if (scope === 'project' && HOME_PATH_KEPT[def.table]?.includes(c.name)) {
        strip.push({ path: '$', homePaths: 'kept' });
      }
      const column: SyncColumn = {
        type: c.type,
        ...(c.notnull ? { notNull: true } : {}),
        ...(c.dflt_value === null ? {} : { default: c.dflt_value }),
        ...(whole ? { class: whole.class } : {}),
        ...(strip.length > 0 ? { strip } : {}),
        ...(def.timestamps.has(c.name) ? { timestamp: true } : {}),
        ...(unsent.has(c.name) || whole?.class === 'strip' ? { onWire: false } : {}),
      };
      return [c.name, column];
    }),
  );
}

function identityOf(spec: RowIdentitySpec): SyncIdentity {
  const displayId = DISPLAY_KEYS[spec.table];
  return {
    kind: spec.kind,
    key: spec.key,
    ...(spec.localKey ? { localKey: spec.localKey } : {}),
    ...(displayId ? { displayId } : {}),
    ...(spec.symmetric ? { symmetric: spec.symmetric } : {}),
    ...(spec.localWhenNull ? { localWhenNull: spec.localWhenNull } : {}),
    ...(spec.localUnlessFirst ? { localUnlessFirst: spec.localUnlessFirst } : {}),
  };
}

function referencesOf(scope: TableScope, def: CaptureTableDef, spec: RowIdentitySpec) {
  const byKey = (kind: 'ref' | 'owner' | 'key', refs: RowIdentitySpec['refs']): SyncReference[] =>
    (refs ?? []).map(({ column, table }) => ({
      column,
      kind,
      table,
      targetColumn: def.refs.get(column)?.key,
    }));
  const references: SyncReference[] = [
    ...byKey('key', spec.keyRefs),
    ...byKey('owner', spec.owners),
    ...byKey('ref', spec.refs),
    ...(spec.uidRefs ?? []).map(
      ({ column, table }): SyncReference => ({ column, kind: 'uid', table }),
    ),
    ...(spec.jsonArrayRefs ?? []).map(({ column, table }): SyncReference => {
      const target = rowIdentitySpec(scope, table);
      return {
        column,
        kind: 'json-array',
        table,
        targetColumn: target?.localKey ?? target?.key[0],
      };
    }),
    ...(spec.storedRefUids ?? []).map(
      ({ column, table, from, source }): SyncReference => ({
        column,
        kind: source === 'text_hash' ? 'stored-text-hash' : 'stored-uid',
        table,
        from,
      }),
    ),
  ];
  return references;
}

function foreignKeysOf(db: DatabaseSync, table: string): SyncForeignKey[] {
  const rows = db
    .prepare(
      'SELECT id, "table", "from", "to", on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq',
    )
    .all(table) as Array<{
    id: number;
    table: string;
    from: string;
    to: string | null;
    on_delete: string;
  }>;
  return [...new Set(rows.map((r) => r.id))]
    .map((id) => rows.filter((r) => r.id === id))
    .map((key) => ({
      columns: key.map((r) => r.from),
      table: key[0]?.table ?? '',
      targetColumns: key.flatMap((r) => (r.to === null ? [] : [r.to])),
      onDelete: key[0]?.on_delete ?? '',
    }))
    .sort((a, b) => (a.columns.join() < b.columns.join() ? -1 : 1));
}

/** The primary key and every UNIQUE index of `table`, each once. */
function uniqueKeysIn(
  db: DatabaseSync,
  table: string,
  info: readonly ColumnRow[],
  report: Report,
): Array<Omit<SyncUniqueKey, 'onClash'>> {
  const keys = new Map<string, Omit<SyncUniqueKey, 'onClash'>>();
  const add = (columns: readonly string[], where?: string) =>
    keys.set(JSON.stringify([columns, where]), { columns, ...(where ? { where } : {}) });
  const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  if (pk.length > 0) add(pk.map((c) => c.name));
  const indexes = db
    .prepare(
      `SELECT l.name, l.partial, m.sql FROM pragma_index_list(?) l
         LEFT JOIN main.sqlite_master m ON m.type = 'index' AND m.name = l.name
        WHERE l."unique" = 1`,
    )
    .all(table) as Array<{ name: string; partial: number; sql: string | null }>;
  for (const index of indexes) {
    const columns = (
      db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name) as Array<{
        name: string | null;
      }>
    ).map((c) => c.name);
    const where = index.partial
      ? /\bWHERE\s+([\s\S]+)$/i
          .exec(index.sql ?? '')?.[1]
          ?.replace(/\s+/g, ' ')
          .trim()
      : undefined;
    if (columns.includes(null)) {
      report(`unique index ${index.name} is over an expression, which the catalog cannot describe`);
    } else if (index.partial && !where) {
      report(`unique index ${index.name} is partial, but its WHERE text was not found`);
    } else {
      add(columns as string[], where);
    }
  }
  return [...keys.values()].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

function uniqueKeysOf(
  db: DatabaseSync,
  scope: TableScope,
  def: CaptureTableDef,
  spec: RowIdentitySpec,
  info: readonly ColumnRow[],
  report: Report,
): SyncUniqueKey[] {
  const answers = KEY_CLASHES[scope][spec.table] ?? {};
  const unused = new Set(Object.keys(answers));
  const out: SyncUniqueKey[] = [];
  for (const key of uniqueKeysIn(db, spec.table, info, report)) {
    const name = key.columns.join();
    // A row number each device assigns for itself never clashes across devices.
    if (name === UID_COLUMN || (def.localRowid && key.columns.includes(def.localRowid))) continue;
    let onClash: SyncKeyClash | undefined;
    if (spec.kind === 'natural' && spec.key.every((k) => key.columns.includes(k))) {
      onClash = 'same-row';
    } else if (name === DISPLAY_KEYS[spec.table]?.column) {
      onClash = 'next-free';
    } else if (spec.kind === 'minted' && name === spec.key.join()) {
      // The applier holds the insert (`key-collision`); nothing renames it.
      onClash = 'refuse';
    } else if (Object.hasOwn(answers, name)) {
      onClash = answers[name];
      unused.delete(name);
    }
    if (onClash) out.push({ ...key, onClash });
    else report(`unique key (${name}) has no clash answer: add one to KEY_CLASHES`);
  }
  for (const name of unused) {
    report(`KEY_CLASHES answers (${name}), which no unique key of the store needs`);
  }
  return out;
}

const ROUTING_KEYS = ['column', 'routes', 'otherwise', 'reason'];

/**
 * The routing of a table's rows as the catalog says it. An entry this function
 * does not know is a problem: left out here, no server would hear of it.
 *
 * @param routing - The registry's routing.
 * @param report - Takes each problem.
 * @task T16087
 */
export function rowRoutingOf(
  routing: RowRouting,
  report: Report,
): NonNullable<SyncRowsTable['rowRouting']> {
  for (const key of Object.keys(routing)) {
    if (!ROUTING_KEYS.includes(key)) {
      report(`its rowRouting has the entry "${key}", which the catalog cannot say`);
    }
  }
  const { column, routes, otherwise } = routing;
  return { column, routes, ...(otherwise ? { otherwise } : {}) };
}

function rowsTable(
  db: DatabaseSync,
  scope: TableScope,
  spec: RowIdentitySpec,
  isParent: boolean,
  report: Report,
): SyncCatalogTable | undefined {
  const cls = classifyTable(scope, spec.table);
  if (cls.kind !== 'entry') return undefined;
  if (cls.class === 'portable-secret') {
    return {
      sync: 'sealed',
      class: 'portable-secret',
      ...provisionalOf(cls.entry),
      ...columnClassesOf(cls.entry),
    };
  }
  const def = captureTableDef(db, scope, spec.table);
  if (!def) {
    report('it is in the sync set but not in the migrated store');
    return undefined;
  }
  const info = tableInfo(db, spec.table);
  const references = referencesOf(scope, def, spec);
  const known = new Set(info.map((c) => c.name));
  const named = [
    ...spec.key,
    ...(cls.entry.columns ?? []).map((o) => o.column),
    ...def.timestamps,
    ...references.flatMap((r) => (r.from ? [r.column, r.from] : [r.column])),
  ];
  for (const column of new Set(named)) {
    if (!known.has(column)) report(`a registry names its column ${column}, which it does not have`);
  }
  for (const r of references) {
    if (!rowIdentitySpec(scope, r.table)) {
      report(`${r.column} points at ${r.table}, which has no row identity`);
    }
  }
  const onParentDelete = ON_REMOTE_PARENT_DELETE[spec.table];
  if (isParent && !onParentDelete) {
    report('synced tables have foreign keys to it, but ON_REMOTE_PARENT_DELETE has no rule for it');
  }
  const { rowRouting } = cls.entry;
  const table: SyncRowsTable = {
    sync: 'rows',
    class: cls.class,
    ...provisionalOf(cls.entry),
    ...(rowRouting ? { rowRouting: rowRoutingOf(rowRouting, report) } : {}),
    identity: identityOf(spec),
    ...(def.appendOnly ? { appendOnly: true } : {}),
    columns: columnsOf(scope, def, spec, info, report),
    ...(def.retired ? { retired: [...def.retired].sort() } : {}),
    references,
    foreignKeys: foreignKeysOf(db, spec.table),
    ...(isParent && onParentDelete ? { onParentDelete } : {}),
    ...(FILE_COLUMNS[scope][spec.table]
      ? { file: { sha256: FILE_COLUMNS[scope][spec.table] } }
      : {}),
    uniqueKeys: uniqueKeysOf(db, scope, def, spec, info, report),
  };
  for (const [name, column] of Object.entries(table.columns)) {
    if (column.onWire === false || !HASH_NAME.test(name)) continue;
    if (table.file?.sha256 === name) continue;
    if (NOT_A_FILE.has(name) || NOT_A_FILE.has(`${spec.table}.${name}`)) continue;
    report(`${name} looks like a file's hash: add it to FILE_COLUMNS or NOT_A_FILE`);
  }
  return table;
}

/** Whether a table's class syncs and the runtime still uses it. A table without a class is a problem. */
function classSyncs(scope: TableScope, table: string, report: Report): boolean {
  const cls = classifyTable(scope, table);
  if (cls.kind === 'pending' || cls.kind === 'unclassified') {
    report(
      'it has no class, so whether it syncs is unknown: classify it in table-classification.ts',
    );
    return false;
  }
  if (cls.kind === 'entry' && cls.entry.status === 'frozen-legacy') return false;
  return isPortableTableClass(cls.class);
}

function scopeCatalog(
  db: DatabaseSync,
  scope: TableScope,
  problems: string[],
): Record<string, SyncCatalogTable> {
  const syncSet = new Set(syncSetTables(scope));
  const parents = syncSetChildKeys(db, scope);
  const inStore = db
    .prepare(
      "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
    )
    .all() as Array<{ name: string }>;
  // An exempt table a fresh store leaves out is still named.
  const names = new Set([
    ...inStore.map((t) => t.name),
    ...syncSet,
    ...Object.keys(ROW_IDENTITY_EXEMPT[scope]),
  ]);
  const out: Record<string, SyncCatalogTable> = {};
  for (const name of [...names].sort()) {
    const report: Report = (problem) => problems.push(`${scope}.${name}: ${problem}`);
    if (!classSyncs(scope, name, report)) continue;
    const spec = syncSet.has(name) ? rowIdentitySpec(scope, name) : undefined;
    const cls = classifyTable(scope, name);
    const exemption = ROW_IDENTITY_EXEMPT[scope][name];
    if (spec) {
      const table = rowsTable(db, scope, spec, parents.has(name), report);
      if (table) out[name] = table;
    } else if (exemption && 'class' in cls) {
      const entry = cls.kind === 'entry' ? cls.entry : undefined;
      out[name] = {
        sync: 'not-sent',
        class: cls.class,
        ...provisionalOf(entry),
        ...columnClassesOf(entry),
        task: exemption.task,
      };
    } else {
      report('its class syncs, but it has neither a row identity nor an exemption');
    }
  }
  for (const [name, column] of Object.entries(FILE_COLUMNS[scope])) {
    const table = out[name];
    const fact = table?.sync === 'rows' ? table.columns[column] : undefined;
    if (!fact || fact.onWire === false)
      problems.push(`${scope}.${name}: FILE_COLUMNS names ${column}, which does not travel`);
  }
  return out;
}

/**
 * The facts of every synced table.
 *
 * @param stores - A fully migrated store of each scope.
 * @returns The catalog, tables in name order.
 * @throws Error naming every table or unique key it has no answer for.
 * @task T16180
 */
export function deriveSyncCatalog(stores: Readonly<Record<TableScope, DatabaseSync>>): SyncCatalog {
  const problems: string[] = [];
  const catalog = {
    project: scopeCatalog(stores.project, 'project', problems),
    global: scopeCatalog(stores.global, 'global', problems),
  };
  if (problems.length > 0) {
    throw new Error(`The sync catalog has no answer for:\n- ${problems.join('\n- ')}`);
  }
  return catalog;
}

/** JSON with one line per fact: objects open down to `depth`, then stay on one line. */
function renderJson(value: unknown, depth: number, indent = ''): string {
  if (depth === 0 || value === null || typeof value !== 'object') return JSON.stringify(value);
  const inner = `${indent}  `;
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  const items = Object.entries(value).map(
    ([key, v]) =>
      `${inner}${Array.isArray(value) ? '' : `${JSON.stringify(key)}: `}${renderJson(v, depth - 1, inner)}`,
  );
  return items.length === 0 ? open + close : `${open}\n${items.join(',\n')}\n${indent}${close}`;
}

/**
 * The text of `merge/sync-catalog.generated.ts`.
 *
 * @param catalog - What {@link deriveSyncCatalog} returned.
 * @returns The file's whole text.
 * @task T16180
 */
export function renderSyncCatalog(catalog: SyncCatalog): string {
  return `// GENERATED by store/__tests__/sync-catalog-gate.test.ts. Do not edit. From packages/core, update it with:
//   CLEO_TEST_UPDATE_SYNC_CATALOG=1 pnpm vitest run src/store/__tests__/sync-catalog-gate.test.ts

import type { SyncCatalog } from './sync-catalog.js';

/** The facts of every synced table, by scope and table name (T16180). */
// biome-ignore format: generated, one fact per line
export const SYNC_CATALOG: SyncCatalog = ${renderJson(catalog, 4)};
`;
}
