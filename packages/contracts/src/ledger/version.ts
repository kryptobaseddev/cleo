/**
 * The change-journal transaction format version, in a module without zod so a
 * reader that only compares versions does not load the ledger schemas (T15077).
 *
 * @module ledger/version
 * @task T12344
 */

/**
 * The newest transaction format this build reads (`LedgerTxn.v`). It writes 1.
 *
 * Format 2 adds `shared` (T16554). Nothing may write it before Cleo Nexus reads
 * it and leaves transaction ids out of its project activity.
 */
export const LEDGER_TXN_VERSION = 2;
