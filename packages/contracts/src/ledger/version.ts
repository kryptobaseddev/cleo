/**
 * The change-journal transaction format version, in a module without zod so a
 * reader that only compares versions does not load the ledger schemas (T15077).
 *
 * @module ledger/version
 * @task T12344
 */

/** The transaction format version this build writes and reads (`LedgerTxn.v`). */
export const LEDGER_TXN_VERSION = 1;
