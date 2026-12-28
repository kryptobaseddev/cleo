/**
 * The canonical text of one row for a per-row digest, and nothing else: the
 * caller hashes it. The vault manifest reads rows from SQLite, Cleo Nexus from
 * wire values, and both must get the same text for the same row (T15187).
 *
 * @module store/sync/row-digest
 * @task T15187
 */

import type { LedgerWireValue } from '@cleocode/contracts/ledger';

/** One cell as the digest text spells it. An integral REAL counts as an integer. */
export type DigestCell =
  | string
  | null
  | { readonly i: string }
  | { readonly f: number }
  | { readonly b: string };

/**
 * One stored SQLite value as a digest cell.
 *
 * @param v - The value as `node:sqlite` returns it.
 * @param relocate - Rewrites a path-carrying string first; null leaves strings as they are.
 * @returns The cell.
 */
export function digestCell(
  v: unknown,
  relocate: ((s: string) => string) | null = null,
): DigestCell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return { i: v.toString() };
  if (typeof v === 'number') return Number.isInteger(v) ? { i: String(v) } : { f: v };
  if (typeof v === 'string') return relocate ? relocate(v) : v;
  if (v instanceof Uint8Array) return { b: Buffer.from(v).toString('hex') };
  return String(v);
}

/** The number a wire REAL (`%!.17g` text) spells; SQLite writes infinity as `Inf`. */
function realOf(text: string): number {
  const inf = /^([+-]?)Inf$/i.exec(text);
  if (inf) return inf[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  return Number(text);
}

/**
 * One typed wire value as the same digest cell its stored value has.
 *
 * @param v - The wire value (journal spec §2.6).
 * @returns The cell.
 *
 * @example
 * ```ts
 * digestCellOfWire(42);            // { i: '42' }
 * digestCellOfWire({ $r: '0.5' }); // { f: 0.5 }
 * ```
 */
export function digestCellOfWire(v: LedgerWireValue): DigestCell {
  if (v === null || typeof v !== 'object') return digestCell(v);
  if ('$i' in v) return { i: v.$i };
  if ('$r' in v) return digestCell(realOf(v.$r));
  return { b: Buffer.from(v.$b, 'base64').toString('hex') };
}

/**
 * The text whose SHA-256 is the row's digest.
 *
 * @param cells - The row's cells in the table's column order.
 * @returns The canonical text.
 */
export function rowDigestText(cells: readonly DigestCell[]): string {
  return JSON.stringify(cells);
}
