/**
 * Acceptance-criterion identity: canonical text, text hash and row id.
 *
 * A leaf module with no schema imports. The store computes AC row identities
 * whenever it opens (`store/row-identity.ts`, `store/sqlite-data-accessor.ts`),
 * and `./ac-table.js` imports the zod acceptance-gate schema, which every
 * command opening a store would otherwise load. `./ac-table.js` re-exports
 * these helpers.
 *
 * @adr ADR-079-r1 §2.2
 * @task T10508
 * @task T13126 - split out of ac-table.ts
 */

import { createHash } from 'node:crypto';
import type { AcceptanceGate, AcceptanceItem } from '@cleocode/contracts';

/**
 * Canonical text used for AC hashing/idempotency. It deliberately ignores
 * display-only ordering and task lifecycle fields: ordinals, titles, and
 * statuses never enter this value.
 */
export function canonicalizeAcText(text: string): string {
  return text.normalize('NFKC').replace(/\r\n?/g, '\n').trim();
}

/** Build a deterministic sha256 over the canonical AC representation. */
export function acTextHash(text: string): string {
  return createHash('sha256').update(canonicalizeAcText(text)).digest('hex');
}

/**
 * Deterministic UUID-shaped AC id derived only from owning task + canonical AC identity.
 * This is UUIDv5-shaped for ecosystem compatibility, but it is intentionally
 * implemented with SHA-256 so we do not introduce a new runtime dependency.
 */
export function buildAcRowId(taskId: string, canonicalIdentity: string): string {
  const hex = createHash('sha256')
    .update(`cleo-ac-row\0${taskId}\0${canonicalIdentity}`)
    .digest('hex');
  const chars = hex.split('');
  chars[12] = '5';
  chars[16] = ((Number.parseInt(chars[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${chars.slice(0, 8).join('')}-${chars.slice(8, 12).join('')}-${chars
    .slice(12, 16)
    .join('')}-${chars.slice(16, 20).join('')}-${chars.slice(20, 32).join('')}`;
}

type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | CanonicalJson[]
  | { [key: string]: CanonicalJson };

/** Deterministically stringify structured AC objects by sorting object keys recursively. */
function stableStringify(value: CanonicalJson): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

/**
 * Coerce an {@link AcceptanceItem} into the canonical row `text` form.
 *
 * Plain strings pass through; structured {@link import('@cleocode/contracts').AcceptanceGate}
 * objects are JSON-serialised so the row preserves the structured payload
 * for future round-tripping (decision D013 § "structured-gate retention").
 *
 * @param item — AC item from the in-memory Task.acceptance array
 * @returns canonical text string for the `task_acceptance_criteria.text` column
 */
export function acItemToText(item: AcceptanceItem): string {
  if (typeof item === 'string') return item.trim();
  // Structured gate — preserve full shape as canonical JSON. Readers may
  // JSON-parse when they detect a leading `{`.
  return stableStringify(item as unknown as CanonicalJson);
}

/** Stable source key for a T760 structured gate projected into an evidence-bound AC row. */
export function evidenceBoundSourceKey(gate: AcceptanceGate, canonicalText: string): string {
  const req = typeof gate.req === 'string' ? gate.req.trim() : '';
  if (req.length > 0) return `evidence:${req}`;
  return `evidence:${acTextHash(canonicalText).slice(0, 32)}`;
}
