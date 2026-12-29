/**
 * Shared Drizzle schema-construction helpers (SOLID/DRY groundwork).
 *
 * This module hosts column-group and table factories that eliminate verbatim
 * duplication across the consolidated residency-split schema modules
 * (`cleo-project/`, `cleo-global/`, `cleo-shared/`). Factories here are
 * **physical-schema-preserving**: they emit exactly the same DDL the inline
 * definitions did, so applying them produces zero migration drift.
 *
 * @see .cleo/rcasd/adr-090-nexus-graph-residency-split.md §5 (SOLID/DRY groundwork)
 * @task T11543
 * @epic T11535
 * @saga T11242
 */

import { createHash } from 'node:crypto';
import { customType, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { COLUMN_TRANSFORMS } from './column-transforms.js';

export {
  COLUMN_TRANSFORMS,
  type ColumnTransform,
  transformColumnValue,
  transformColumnValues,
} from './column-transforms.js';

/**
 * The canonical two-column shape of a `*_schema_meta` key-value table:
 * `key` (`TEXT PRIMARY KEY`) + `value` (`TEXT NOT NULL`), in that order.
 *
 * Factored into a single builder so every domain's `*_schema_meta` table is
 * constructed from the identical column map — the source of the zero-drift
 * guarantee. Spread into {@link makeSchemaMetaTable}'s `sqliteTable` call.
 */
const schemaMetaColumns = {
  /** Config key. */
  key: text('key').primaryKey(),
  /** Config value. */
  value: text('value').notNull(),
} as const;

/**
 * Physical column shape of a canonical `*_schema_meta` key-value table.
 *
 * Derived from {@link makeSchemaMetaTable}'s return so the explicit table type
 * (column names, affinities, PK/NOT-NULL flags) stays in lockstep with the
 * factory body — no hand-maintained column generics to drift.
 */
export type SchemaMetaTable = ReturnType<typeof makeSchemaMetaTable>;

/**
 * Factory for the canonical schema-version key-value table.
 *
 * Every CLEO domain DB carries a `*_schema_meta` table with the byte-identical
 * `{ key TEXT PRIMARY KEY, value TEXT NOT NULL }` shape. This factory is the
 * single source of truth for that shape so the columns never drift apart across
 * domains. The emitted DDL is identical to the prior inline definitions.
 *
 * @param tableName Fully-qualified physical table name, e.g. `'nexus_schema_meta'`.
 * @returns A Drizzle SQLite table with `key` (PK) and `value` (NOT NULL) text columns.
 *
 * @example
 * ```ts
 * export const nexusSchemaMeta = makeSchemaMetaTable('nexus_schema_meta');
 * ```
 */
export function makeSchemaMetaTable(tableName: string) {
  return sqliteTable(tableName, schemaMetaColumns);
}

/**
 * A TEXT column that scrubs secrets on every Drizzle write (T13855).
 *
 * The audit tables record command params and responses verbatim, and
 * `tasks_audit_log` syncs, so `service connect --token …` put the token in the
 * cloud vault. Redacting in the column's `toDriver` covers every Drizzle
 * writer of the column at once with the transform {@link COLUMN_TRANSFORMS}
 * names for it, the same one the sync apply path uses. The DDL is plain
 * `text`, identical to `text(name)`.
 *
 * @param table - The physical table name (a {@link COLUMN_TRANSFORMS} key).
 * @param name - The physical column name.
 * @returns A Drizzle column builder for the TEXT column.
 * @throws {Error} When the column has no transform.
 * @task T13855
 */
export const redactedText = (table: string, name: string) => {
  const transform = COLUMN_TRANSFORMS[table]?.[name];
  if (transform === undefined) {
    // @sync-invariant none:input-shape a schema declaration error, raised at module load before any write
    throw new Error(`redactedText: ${table}.${name} has no transform`);
  }
  return customType<{ data: string; driverData: string }>({
    dataType: () => 'text',
    toDriver: transform,
  })(name);
};

/** A token already in its stored form, or the placeholder an unencrypted bundle leaves. */
const STORED_APPROVAL_TOKEN =
  /^(?:(?:resume:)?(?:v2|legacy)-sha256:[0-9a-f]{64}(?::.*)?|redacted:\d+)$/;

/**
 * What `tasks_playbook_approvals.token` holds for a playbook approval token
 * (T16404): its hash, never the token. A stored value is returned unchanged, so
 * a lookup must refuse one before it compares.
 *
 * A receipt (`resume:<token>`) keeps its prefix, and the suffix an older
 * receipt has, so the one-use check still finds it.
 *
 * @param token - A token, a receipt or a stored value.
 * @returns `v2-sha256:<hash>` for a current token, `legacy-sha256:<hash>` for any other.
 * @task T16404
 */
export function storedApprovalToken(token: string): string {
  if (STORED_APPROVAL_TOKEN.test(token)) return token;
  const receipt = token.startsWith('resume:') ? 'resume:' : '';
  const gate = token.slice(receipt.length);
  const [, current, suffix = ''] = /^(v2:[0-9a-f]{32})((?::.*)?)$/.exec(gate) ?? [];
  const hash = createHash('sha256')
    .update(current ?? gate)
    .digest('hex');
  return `${receipt}${current === undefined ? 'legacy' : 'v2'}-sha256:${hash}${suffix}`;
}
