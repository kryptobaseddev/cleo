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
 * @module store/sync/merge/shared
 * @task T15187
 */

export { LedgerOp, LedgerTxn, LedgerValue, LedgerWireValue } from '@cleocode/contracts/ledger';
export { LEDGER_TXN_VERSION } from '@cleocode/contracts/ledger/version.js';
export { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
export { compareHlc, encodeHlc, type Hlc, parseHlc } from '../hlc.js';
export {
  type DigestCell,
  digestCell,
  digestCellOfWire,
  rowDigestText,
} from '../row-digest.js';
export { canonicalJson, decodeEnc, type WireValue } from '../sealer-values.js';
export * from './index.js';
