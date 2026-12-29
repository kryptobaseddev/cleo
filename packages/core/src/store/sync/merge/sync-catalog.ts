/**
 * The facts of every synced table, for a server that decides pushes without a
 * store (T16180; Cleo Nexus, "What the server needs from CLEO core").
 *
 * The data is generated from the registries and the migrated schema
 * (`sync-catalog.generated.ts`, written by `store/sync/sync-catalog-derive.ts`
 * through its test) and never edited by hand. This module imports nothing at
 * run time but that data. Only `shared.ts` exports it, so the CLI never loads
 * it at startup.
 *
 * @module store/sync/merge/sync-catalog
 * @task T16180
 */

import type {
  ColumnClass,
  RowIdentityKind,
  SymmetricEdge,
  TableClass,
  TableScope,
} from '@cleocode/contracts';
import type { ParentDeletePolicy } from '../apply/parent-delete.js';
import { SYNC_CATALOG } from './sync-catalog.generated.js';

export { SYNC_CATALOG };

/** A part of a JSON column that leaves the device changed or not at all (T16407). */
export interface SyncStripPart {
  /** `$` followed by `.name`, `.*` (every key) and `[*]` (every element). */
  readonly path: string;
  /**
   * Present when the part must stay: only an absolute path is changed there, to
   * its last segment. Otherwise the part never travels.
   */
  readonly absoluteOnly?: true;
  /**
   * Present on `$`. `true`: the text travels with every home directory as `~`
   * (`withoutHomePaths`, T16413). `'kept'`: it travels as written, because a
   * stored hash covers it, so never rewrite it. A home directory in it has to be
   * edited out before a project moves to the readable stream.
   */
  readonly homePaths?: true | 'kept';
}

/** One column of a synced table. */
export interface SyncColumn {
  /** Declared SQLite type (may be empty). */
  readonly type: string;
  /** Present when the column is declared `NOT NULL`. */
  readonly notNull?: boolean;
  /** The column's default as SQL text, when it has one. */
  readonly default?: string;
  /** The column's own class, when it differs from the table's. */
  readonly class?: ColumnClass;
  /** The parts of a JSON column the device leaves out; the rest of the value travels. */
  readonly strip?: readonly SyncStripPart[];
  /** A TEXT timestamp that travels in the canonical form. */
  readonly timestamp?: boolean;
  /**
   * `false` when an op's images never carry the column: a local-only or
   * `strip` column, a device's own row number, a secret the seal drops, or the local key behind
   * a stored uid. `uid` and `birth_fp` travel as the op's `u` and `bfp`.
   *
   * A `portable-secret` column never travels on a readable stream either,
   * sealed or not. For both a server stores nothing and answers
   * `forbidden-column`; the client leaves the value out and signs again (T16407).
   */
  readonly onWire?: boolean;
}

/**
 * How a column names another row.
 *
 * - `ref`, `owner`, `key`: the store holds the target's local key
 *   ({@link SyncReference.targetColumn}) and the op carries its uid. An `owner` is
 *   part of a minted row's identity, a `key` part of a natural row's key.
 * - `uid`: the store and the op both hold the target's uid.
 * - `json-array`: a JSON array of the target's local keys, which travels as it
 *   is stored: a renumbered target leaves an old key in it.
 * - `stored-uid`, `stored-text-hash`: a copy of the target's uid or of the
 *   hash of its text, taken through the local key in {@link SyncReference.from}.
 */
export type SyncReferenceKind =
  | 'ref'
  | 'owner'
  | 'key'
  | 'uid'
  | 'json-array'
  | 'stored-uid'
  | 'stored-text-hash';

/** A column that names a row of another synced table (or of its own). */
export interface SyncReference {
  readonly column: string;
  readonly kind: SyncReferenceKind;
  /** The table it points at. */
  readonly table: string;
  /** The target's local key column, for the kinds that hold one. */
  readonly targetColumn?: string;
  /** The column the stored copy was read through (`stored-*` only). */
  readonly from?: string;
}

/** A foreign key SQLite enforces. */
export interface SyncForeignKey {
  readonly columns: readonly string[];
  readonly table: string;
  /** The target's columns; empty when the key names none (its primary key). */
  readonly targetColumns: readonly string[];
  /** The `ON DELETE` action, for example `CASCADE`. */
  readonly onDelete: string;
}

/**
 * What a second row with an equal unique key means.
 *
 * - `same-row`: cannot happen between two rows, because the key holds the
 *   table's natural key and so gives both the same uid.
 * - `next-free`: a number; the later row takes the next free one.
 * - `suffix-uid`: the row with the greater uid takes
 *   `<value>-<last 8 hex digits of its uid>`.
 * - `park`: never a reason to refuse. Both rows stand; the one with the better
 *   claim shows the value, and the other holds a negative stand-in for it until a
 *   device writes it a free one (`placeOf` in the row identity registry, T16060).
 * - `refuse`: the later write does not stand.
 */
export type SyncKeyClash = 'same-row' | 'next-free' | 'suffix-uid' | 'park' | 'refuse';

/** A primary key or UNIQUE index that holds across devices. */
export interface SyncUniqueKey {
  readonly columns: readonly string[];
  /** The rows a partial index covers, as SQL text; absent when it covers all. */
  readonly where?: string;
  readonly onClash: SyncKeyClash;
}

/** A counter display id, for example `T001`. */
export interface SyncDisplayId {
  readonly column: string;
  readonly prefix: string;
  /** Minimum digits, zero-padded. */
  readonly width: number;
}

/** How rows of a table are told apart. */
export interface SyncIdentity {
  readonly kind: RowIdentityKind;
  /** The key columns, in hash order. */
  readonly key: readonly string[];
  /** A key each device numbers for itself, which other tables point at. */
  readonly localKey?: string;
  readonly displayId?: SyncDisplayId;
  /** Relation types whose two ends are one unordered pair. */
  readonly symmetric?: SymmetricEdge;
  /** A row with NULL in one of these key columns stays on its device. */
  readonly localWhenNull?: readonly string[];
  /** Of rows sharing the key, only the first by these columns syncs. */
  readonly localUnlessFirst?: readonly string[];
}

/** What every table's entry may say about its class. */
export interface SyncTableClass {
  readonly class: TableClass;
  /** Present when the owner has not ruled on the class yet, so it may change. */
  readonly provisional?: true;
}

/** A column whose class differs from its table's, for a table listed without its columns. */
export interface SyncColumnClass {
  readonly column: string;
  readonly class: ColumnClass;
  readonly jsonPath?: string;
}

/** A table whose rows travel in the journal. */
export interface SyncRowsTable extends SyncTableClass {
  readonly sync: 'rows';
  /**
   * A column whose value gives a row its own class. A row without a value uses
   * {@link class}; a value that is not listed uses `otherwise`, or {@link class}
   * when there is none.
   */
  readonly rowRouting?: {
    readonly column: string;
    readonly routes: Readonly<Record<string, TableClass>>;
    readonly otherwise?: TableClass;
  };
  readonly identity: SyncIdentity;
  /** Rows are only ever inserted or deleted. */
  readonly appendOnly?: boolean;
  /** By column name, in table order. */
  readonly columns: Readonly<Record<string, SyncColumn>>;
  /** Columns a migration dropped: ignore them in an older device's op. */
  readonly retired?: readonly string[];
  readonly references: readonly SyncReference[];
  readonly foreignKeys: readonly SyncForeignKey[];
  /**
   * What deleting a row does to `ON DELETE CASCADE` children that remain.
   * Present when a synced table has a foreign key to this one.
   */
  readonly onParentDelete?: ParentDeletePolicy;
  /**
   * Present when a row names a file: the column with the sha256 of its bytes,
   * which a server must hold before it can serve the row to another device (T16535).
   */
  readonly file?: { readonly sha256: string };
  /** Without `uid`, which every table has, and without a device's own row number. */
  readonly uniqueKeys: readonly SyncUniqueKey[];
}

/** A table of credentials: its rows travel sealed on the encrypted path only. A readable stream refuses them. */
export interface SyncSecretTable extends SyncTableClass {
  readonly sync: 'sealed';
  readonly class: 'portable-secret';
  readonly columnClasses?: readonly SyncColumnClass[];
}

/**
 * A table whose class syncs but whose rows the journal does not carry yet. A
 * server refuses every row of it, whatever its columns say.
 */
export interface SyncUnsentTable extends SyncTableClass {
  readonly sync: 'not-sent';
  readonly columnClasses?: readonly SyncColumnClass[];
  /** The task that settles how it travels. */
  readonly task: string;
}

/** What a server knows of one table. */
export type SyncCatalogTable = SyncRowsTable | SyncSecretTable | SyncUnsentTable;

/** Every table whose class syncs, by scope and physical name. */
export type SyncCatalog = Readonly<Record<TableScope, Readonly<Record<string, SyncCatalogTable>>>>;

/**
 * The catalog entry of one table.
 *
 * @param scope - The store the table lives in.
 * @param table - Its physical name; it may come straight from an op.
 * @returns The entry, or `undefined` when no table of that name syncs.
 * @task T16180
 */
export function syncCatalogTable(scope: TableScope, table: string): SyncCatalogTable | undefined {
  const tables = SYNC_CATALOG[scope];
  return Object.hasOwn(tables, table) ? tables[table] : undefined;
}

/**
 * The class of one row, for a device and a server alike.
 *
 * A routing value of null is the table's class. One the routes do not list is
 * `otherwise`, or the table's class when the table has none. A change that does
 * not carry the routing column says nothing: the stored row decides.
 *
 * @param table - The row's table.
 * @param change - The values at hand: a whole row, or a part of one.
 * @param stored - The row as it is stored, when `change` is a part.
 * @returns The class, or `undefined` when neither carries the routing column.
 * @task T16087
 */
export function syncRowClass(
  table: Pick<SyncRowsTable, 'class' | 'rowRouting'>,
  change: Readonly<Record<string, unknown>>,
  stored?: Readonly<Record<string, unknown>> | null,
): TableClass | undefined {
  const { rowRouting } = table;
  if (!rowRouting) return table.class;
  const { column, routes, otherwise } = rowRouting;
  const value = change[column] === undefined ? stored?.[column] : change[column];
  if (value === undefined) return undefined;
  if (value === null) return table.class;
  const own = typeof value === 'string' && Object.hasOwn(routes, value) ? routes[value] : otherwise;
  return own ?? table.class;
}
