/**
 * The canonical text of one row for a per-row digest, and nothing else: the
 * caller hashes it. The vault manifest reads rows from SQLite, Cleo Nexus from
 * wire values, and equal cells give equal text (T15187).
 *
 * The cells must already mean the same thing. A wire row differs from a stored
 * one in four ways, and the caller settles them first: a reference travels as
 * the target's uid but is stored as its local key, a path under the project
 * root is a placeholder in the manifest, a local-only column counts as NULL,
 * and the cells follow the table's column order.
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
export function realOfWire(text: string): number {
  const t = text.trim();
  if (/^\+?Inf$/.test(t)) return Number.POSITIVE_INFINITY;
  if (t === '-Inf') return Number.NEGATIVE_INFINITY;
  return Number(t);
}

/**
 * One typed wire value as the same digest cell its stored value has. Integers
 * go through BigInt and NaN becomes NULL, as SQLite stores them.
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
  if (typeof v === 'number') return digestCell(Number.isInteger(v) ? BigInt(v) : v);
  if (v === null || typeof v === 'string') return v;
  if ('$i' in v) return digestCell(BigInt(v.$i));
  if ('$b' in v) return digestCell(Buffer.from(v.$b, 'base64'));
  const real = realOfWire(v.$r);
  return Number.isNaN(real) ? null : digestCell(real);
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
