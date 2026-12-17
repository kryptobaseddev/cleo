/**
 * Hard byte cap on default read envelopes (T15046).
 *
 * The MVI token budget ({@link MVI_TRUTH_FIELDS}-aware, LAFS) trims a payload by
 * dropping trailing top-level fields, and keeps an over-budget payload whole when
 * the oversized value sits inside a field it must keep. One careless default call
 * (`cleo session start`, `cleo briefing`, `cleo memory find`) then returned
 * more than a megabyte and filled an agent's context.
 *
 * {@link capEnvelopeData} is the backstop: it measures the serialized payload in
 * UTF-8 bytes and, while it is over {@link ENVELOPE_DATA_BYTE_CAP}, halves the
 * largest string, array or object it finds (fields outside
 * {@link MVI_TRUTH_FIELDS} first). Every cut is disclosed: the payload carries
 * `_truncated: true` and a `_capped` marker naming the cap, the original size,
 * the trimmed paths and the command that prints the full view.
 *
 * @module @cleocode/core/dispatch/envelope-cap
 * @task T15046
 */

import { MVI_TRUTH_FIELDS } from './mvi-projection.js';

/**
 * Documented cap, in UTF-8 bytes of serialized JSON, on the `data` payload of a
 * default (not `--full`) envelope from a capped operation (T15046).
 */
export const ENVELOPE_DATA_BYTE_CAP = 8192;

/** Disclosure stamped on a payload that {@link capEnvelopeData} cut. */
export interface EnvelopeCapMarker {
  /** The cap the payload was cut to, in bytes. */
  capBytes: number;
  /** Serialized size of the payload before the cut, in bytes. */
  originalBytes: number;
  /** JSON-pointer-like paths of the values that were shortened or emptied. */
  trimmed: string[];
  /** The command that prints the uncut payload. */
  fullView: string;
}

/** Options for {@link capEnvelopeData}. */
export interface EnvelopeCapOptions {
  /** The command that prints the uncut payload (named in the marker). */
  fullView: string;
  /** Byte cap; defaults to {@link ENVELOPE_DATA_BYTE_CAP}. */
  capBytes?: number;
}

/** Result of {@link capEnvelopeData}. */
export interface EnvelopeCapResult {
  /** The payload: the input unchanged when it fit, else a cut copy. */
  data: unknown;
  /** True when the payload was cut. */
  capped: boolean;
  /** Serialized size of the input, in bytes. */
  originalBytes: number;
  /** Serialized size of the returned payload, in bytes. */
  bytes: number;
}

/** A shortened string keeps at least this many characters; one under twice it is never cut. */
const MIN_STRING_CHARS = 120;
/** At most this many trimmed paths are listed in the marker. */
const MAX_TRIMMED_PATHS = 20;

/** UTF-8 byte length of a value's JSON serialization. */
function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
}

/** A value that can be shortened, with its size and where it sits. */
interface Candidate {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  path: string;
  size: number;
  protectedField: boolean;
}

/** Plain-object check (arrays and null excluded). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Walk a value, returning its approximate serialized size (characters) and
 * pushing every shortenable child into `out`.
 */
function collect(
  value: unknown,
  path: string,
  protectedField: boolean,
  parent: Candidate['parent'] | null,
  key: string | number,
  out: Candidate[],
): number {
  let size: number;
  let shortenable = false;
  if (typeof value === 'string') {
    size = value.length + 2;
    shortenable = value.length >= 2 * MIN_STRING_CHARS;
  } else if (Array.isArray(value)) {
    size = 2;
    value.forEach((item, i) => {
      size += collect(item, `${path}/${i}`, protectedField, value, i, out) + 1;
    });
    // A one-item container shrinks through its item, which keeps more of it.
    shortenable = value.length > 1;
  } else if (isRecord(value)) {
    size = 2;
    const keys = Object.keys(value);
    for (const k of keys) {
      // The top level decides which fields are protected; nested ones inherit.
      const prot = parent === null ? MVI_TRUTH_FIELDS.includes(k) : protectedField;
      size += k.length + 4 + collect(value[k], `${path}/${k}`, prot, value, k, out);
    }
    shortenable = parent !== null && keys.length > 1;
  } else {
    size = JSON.stringify(value ?? null).length;
  }
  if (shortenable && parent !== null) out.push({ parent, key, path, size, protectedField });
  return size;
}

/** Halve one value in place (a string keeps its first half, a list or object its first half of items). */
function shorten(c: Candidate): void {
  const holder = c.parent as Record<string | number, unknown>;
  const value = holder[c.key];
  if (typeof value === 'string') {
    const keep = Math.floor(value.length / 2);
    holder[c.key] = `${value.slice(0, keep)}…[${value.length - keep} chars cut]`;
  } else if (Array.isArray(value)) {
    holder[c.key] = value.slice(0, Math.ceil(value.length / 2));
  } else if (isRecord(value)) {
    const keys = Object.keys(value);
    const kept = keys.slice(0, Math.ceil(keys.length / 2));
    holder[c.key] = Object.fromEntries(kept.map((k) => [k, value[k]]));
  }
}

/**
 * Cut a default envelope's `data` payload to a byte cap, disclosing every cut.
 *
 * A payload at or under the cap is returned as-is (same reference). Otherwise a
 * deep copy is shortened, largest value first and fields outside
 * {@link MVI_TRUTH_FIELDS} before protected ones, until it fits; when even that
 * cannot fit, the payload is reduced to its disclosure alone. A cut object
 * payload gains `_truncated: true` and `_capped` ({@link EnvelopeCapMarker});
 * any other payload is wrapped as `{ _truncated, _capped, value }`.
 *
 * @param data - The envelope's `data` payload.
 * @param options - The full-view command and optional cap.
 * @returns The (possibly cut) payload and its sizes.
 *
 * @example
 * ```ts
 * const { data } = capEnvelopeData(briefing, { fullView: 'cleo briefing --full' });
 * ```
 *
 * @task T15046
 */
export function capEnvelopeData(data: unknown, options: EnvelopeCapOptions): EnvelopeCapResult {
  const capBytes = options.capBytes ?? ENVELOPE_DATA_BYTE_CAP;
  const originalBytes = jsonBytes(data);
  if (originalBytes <= capBytes) {
    return { data, capped: false, originalBytes, bytes: originalBytes };
  }
  const root: Record<string, unknown> = isRecord(data)
    ? (structuredClone(data) as Record<string, unknown>)
    : { value: structuredClone(data) };
  const trimmed: string[] = [];
  const marker: EnvelopeCapMarker = {
    capBytes,
    originalBytes,
    trimmed,
    fullView: options.fullView,
  };
  const stamped = (): Record<string, unknown> => ({ ...root, _truncated: true, _capped: marker });

  // Each pass halves one value, so the loop is bounded by the payload's size.
  for (let pass = 0; pass < 10_000; pass++) {
    if (jsonBytes(stamped()) <= capBytes) break;
    const candidates: Candidate[] = [];
    collect(root, '', false, null, '', candidates);
    const pool = candidates.some((c) => !c.protectedField)
      ? candidates.filter((c) => !c.protectedField)
      : candidates;
    if (pool.length === 0) break;
    const largest = pool.reduce((a, b) => (b.size > a.size ? b : a));
    shorten(largest);
    if (!trimmed.includes(largest.path) && trimmed.length < MAX_TRIMMED_PATHS) {
      trimmed.push(largest.path);
    }
  }

  let result = stamped();
  if (jsonBytes(result) > capBytes) {
    // Not even the shortened fields fit: return the disclosure alone.
    result = { _truncated: true, _capped: { ...marker, trimmed: ['/'] } };
  }
  return { data: result, capped: true, originalBytes, bytes: jsonBytes(result) };
}
