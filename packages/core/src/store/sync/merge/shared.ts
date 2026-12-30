/**
 * `@cleocode/core/sync/merge`: how CLEO reads and merges change-journal ops,
 * for a server that folds the same ops as a device (T15187, Cleo Nexus D017).
 *
 * It re-exports what the device itself runs, so the two cannot drift. Nothing
 * here opens a store: a test walks the imports and refuses a store, Drizzle or
 * `node:` module. Digests come as text, and the caller hashes them.
 *
 * To fold: parse a transaction with {@link LedgerTxn}, build the table's spec
 * with {@link mergeSpecFor}, then call {@link applyOp} per I, U and D op in
 * stream order. A K op re-keys the row and never reaches {@link applyOp}.
 *
 * To check an op against its table's schema, look the table up with
 * {@link syncCatalogTable} (T16180).
 *
 * To find the stream of a row, ask {@link syncRowClass} for its class (T16087).
 *
 * To send or compare rows, build them with {@link syncRowOf} and hash the texts
 * of {@link syncRowValuesText}, {@link syncRowMergeText} and
 * {@link checksumText}. The golden cases a consumer can run ship beside this as
 * `@cleocode/core/sync/merge/vectors.json`.
 *
 * @module store/sync/merge/shared
 * @task T15187
 * @task T16180
 */

export { LedgerOp, LedgerTxn, LedgerValue, LedgerWireValue } from '@cleocode/contracts/ledger';
export { LEDGER_TXN_VERSION } from '@cleocode/contracts/ledger/version.js';
export { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
export { compareHlc, encodeHlc, type Hlc, parseHlc } from '../hlc.js';
export { withoutHomePaths } from '../home-paths.js';
export {
  type DigestCell,
  digestCell,
  digestCellOfWire,
  rowDigestText,
} from '../row-digest.js';
export { canonicalJson, decodeEnc, type WireValue } from '../sealer-values.js';
export {
  checksumText,
  type SyncFieldMerge,
  type SyncRow,
  syncRowMergeText,
  syncRowOf,
  syncRowValuesText,
} from '../sync-row.js';
export * from './index.js';
export {
  SYNC_CATALOG,
  type SyncCatalog,
  type SyncCatalogTable,
  type SyncColumn,
  type SyncColumnClass,
  type SyncDisplayId,
  type SyncForeignKey,
  type SyncIdentity,
  type SyncKeyClash,
  type SyncReference,
  type SyncReferenceKind,
  type SyncRowsTable,
  type SyncSecretTable,
  type SyncStripPart,
  type SyncUniqueKey,
  type SyncUnsentTable,
  syncCatalogTable,
  syncRowClass,
} from './sync-catalog.js';
