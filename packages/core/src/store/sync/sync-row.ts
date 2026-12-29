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

/** A row of an upload page or a pull, without its table, uid, sequence and digest. */
export interface SyncRow {
  readonly deleted: boolean;
  /** Values by column, NULL ones too. Never `uid`, `birth_fp` or a value that stays on the device. */
  readonly data: Readonly<Record<string, LedgerWireValue>>;
  /** The clock of every column of `data`. */
  readonly fhlc: Readonly<Record<string, string>>;
  /** Only the columns that have such state. */
  readonly merge: Readonly<Record<string, SyncFieldMerge>>;
  /** The newest clock of `fhlc`; of a deleted row the tombstone. */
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
 * @param state - The row, live or deleted.
 * @param identity - Its birth fingerprint, and the uid it moved to.
 * @returns The row to send or to digest.
 * @throws {Error} When the row has no clock: never seen, or live without a column.
 */
export function syncRowOf(
  state: RowState,
  identity: Pick<SyncRow, 'birthFp' | 'movedTo'>,
): SyncRow {
  const data: Record<string, LedgerWireValue> = {};
  const fhlc: Record<string, string> = {};
  const merge: Record<string, SyncFieldMerge> = {};
  let hlc = state.live ? '' : (state.tombstone ?? '');
  for (const [column, field] of state.live ? Object.entries(state.fields) : []) {
    const { value, hlc: at, leave, frontier, derived } = field;
    data[column] = value;
    fhlc[column] = at;
    if (at > hlc) hlc = at;
    if (leave !== undefined || frontier !== undefined || derived !== undefined) {
      merge[column] = {
        ...(leave !== undefined ? { leave } : {}),
        ...(frontier !== undefined ? { frontier } : {}),
        ...(derived !== undefined ? { derived } : {}),
      };
    }
  }
  // @sync-invariant none:input-shape a row without a clock is refused before it is sent; nothing is written
  if (hlc === '') throw new Error('sync row: the row has no clock');
  const { birthFp, movedTo } = identity;
  return { deleted: !state.live, data, fhlc, merge, hlc, birthFp, movedTo };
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
