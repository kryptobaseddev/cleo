/**
 * Pure leaf helpers for detecting lead-handoff wrapper notes without loading
 * session, checkpoint, or schema modules (T15739).
 *
 * @task T15739
 */

/**
 * Parse a whole JSON note, optionally prefixed by the UTC stamp written by
 * `tasks.update`. Never extracts fields from prose or partial snippets.
 *
 * @param note - Raw note string from a task or update input.
 * @returns Parsed JSON value, or `null` when absent or not valid JSON.
 */
export function noteValue(note?: string): unknown {
  if (!note) return null;
  try {
    return JSON.parse(note.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, ''));
  } catch {
    return null;
  }
}

/**
 * Type guard for a parsed note object carrying the `leadHandoff` wrapper key,
 * regardless of whether its payload is valid.
 *
 * @param value - Parsed JSON value returned by {@link noteValue}.
 * @returns `true` when `value` is a non-null object containing `leadHandoff`.
 */
export function isHandoffValue(value: unknown): value is { leadHandoff: unknown } {
  return !!value && typeof value === 'object' && 'leadHandoff' in value;
}

/**
 * Return whether a raw note string is written as a lead handoff or retirement
 * wrapper, whether or not its contents are valid (T15639, T15739).
 *
 * @param note - Raw note string to inspect.
 * @returns `true` when the note parses as an object with a `leadHandoff` key.
 */
export function isHandoffNote(note: string): boolean {
  return isHandoffValue(noteValue(note));
}
