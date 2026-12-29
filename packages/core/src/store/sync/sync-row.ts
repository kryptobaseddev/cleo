/**
 * A row as it travels on a readable stream, and the texts its two digests are
 * made of (cleo-nexus contract cloud-source-of-truth §6.6, version 3).
 *
 * Device and server compare a stream by these texts, so none may change
 * without a new version of the contract. The caller hashes them: SHA-256 over
 * the UTF-8 bytes, lowercase hex.
 *
 * Not `rowDigestText` (./row-digest.ts), which the vault manifest uses: that
 * one goes by column order and folds number spellings.
 *
 * @module store/sync/sync-row
 * @task T15187
 */

import type { LedgerWireValue } from '@cleocode/contracts/ledger';
import type { FieldState, RowState } from './merge/types.js';
import { canonicalJson } from './sealer-values.js';

/** What a column's next merge needs besides its value and clock. */
export type SyncFieldMerge = Pick<FieldState, 'leave' | 'frontier' | 'derived'>;

/**
 * A row of an upload page or a pull, without its table, uid, sequence and digest.
 * Of a deleted row `data`, `fhlc` and `merge` are empty, and `hlc` is the tombstone.
 */
export interface SyncRow {
  readonly deleted: boolean;
  /** Values by column, NULL ones too. Never `uid`, `birth_fp` or a value that stays on the device. */
  readonly data: Readonly<Record<string, LedgerWireValue>>;
  /** The clock of every column of `data`, and of no other column. */
  readonly fhlc: Readonly<Record<string, string>>;
  /** Only the columns that have such state. */
  readonly merge: Readonly<Record<string, SyncFieldMerge>>;
  /** The newest clock of `fhlc`; of a deleted row the tombstone; empty for a row without either. */
  readonly hlc: string;
  readonly birthFp: string | null;
  /** The uid this row was re-keyed to. */
  readonly movedTo: string | null;
}

/**
 * A row's merge state as it travels. `hlc` comes from the field clocks alone:
 * the row clock a store keeps can be newer than every field, when a held edit
 * was sent with its old clock, and the server refuses that one.
 *
 * A store also keeps clocks of columns that stay on the device. They must not
 * move `hlc` either, so only `columns` are taken. A stored field-clock map
 * leaves out what is at the row clock (NULL: every field), so write it out with
 * `fieldHlcsOf` (./row-meta.ts) first.
 *
 * @param state - The row, live or deleted, with a clock for every field.
 * @param columns - The table's columns that travel: on the wire, without `uid` and `birth_fp`.
 * @param identity - Its birth fingerprint, and the uid it moved to.
 * @returns The row to send or to digest. Without any clock its `hlc` is empty, which the server refuses.
 */
export function syncRowOf(
  state: RowState,
  columns: ReadonlySet<string>,
  identity: Pick<SyncRow, 'birthFp' | 'movedTo'>,
): SyncRow {
  const data: Record<string, LedgerWireValue> = {};
  const fhlc: Record<string, string> = {};
  const merge: Record<string, SyncFieldMerge> = {};
  let newest = '';
  for (const [column, field] of Object.entries(state.fields)) {
    if (!columns.has(column)) continue;
    const { value, hlc: at, leave, frontier, derived } = field;
    data[column] = value;
    fhlc[column] = at;
    if (at > newest) newest = at;
    if (leave !== undefined || frontier !== undefined || derived !== undefined) {
      merge[column] = {
        ...(leave !== undefined ? { leave } : {}),
        ...(frontier !== undefined ? { frontier } : {}),
        ...(derived !== undefined ? { derived } : {}),
      };
    }
  }
  const { birthFp, movedTo } = identity;
  return {
    deleted: !state.live,
    data,
    fhlc,
    merge,
    hlc: state.tombstone ?? newest,
    birthFp,
    movedTo,
  };
}

/**
 * The text of a row's `rows` digest: what a person sees of it.
 *
 * @param data - The row's values by column; NULL counts as absent.
 * @returns Canonical JSON.
 */
export function syncRowValuesText(data: SyncRow['data']): string {
  return canonicalJson(Object.fromEntries(Object.entries(data).filter(([, v]) => v !== null)));
}

/**
 * The text of a row's `merge` digest: what later merges are decided by.
 *
 * @param row - The row; its values do not count.
 * @returns Canonical JSON.
 */
export function syncRowMergeText(row: Omit<SyncRow, 'data'>): string {
  const { deleted, fhlc, hlc, merge, birthFp, movedTo } = row;
  return canonicalJson({
    deleted,
    fhlc,
    hlc,
    merge,
    ...(birthFp !== null ? { birthFp } : {}),
    ...(movedTo !== null ? { movedTo } : {}),
  });
}

/**
 * The text of a list's checksum: one line `<key>:<value>` per entry, by key in
 * UTF-8 byte order (a plain string sort differs beyond the basic plane).
 *
 * A table has two: `rows` over its live rows only, which are also its count,
 * and `merge` over all rows, deleted ones too.
 *
 * @param entries - The entries, for a table each row's uid and digest.
 * @returns The lines, each with a line feed; empty for no entries.
 */
export function checksumText(
  entries: ReadonlyArray<{ readonly key: string; readonly value: string }>,
): string {
  return entries
    .map(({ key, value }) => ({ bytes: Buffer.from(key, 'utf8'), line: `${key}:${value}\n` }))
    .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
    .map(({ line }) => line)
    .join('');
}
