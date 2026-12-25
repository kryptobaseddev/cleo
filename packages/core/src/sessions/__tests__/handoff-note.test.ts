/**
 * Leaf contract tests for `handoff-note.ts` (T15739).
 *
 * Ensures `isHandoffNote` stays a zero-import leaf module so plain
 * `cleo update --note` writes never pull `resume-lead` or `lead-checkpoint`.
 *
 * @task T15739
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHandoffNote, isHandoffValue, noteValue } from '../handoff-note.js';

describe('handoff-note leaf helpers (T15739)', () => {
  it('stays a zero-import leaf with no session or checkpoint dependencies', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'handoff-note.ts'), 'utf8');
    expect(source).not.toMatch(/\bfrom\s+['"]/);
    expect(source).not.toMatch(/\bimport\s*\(/);
  });

  it('rejects plain text notes and prose mentioning "leadHandoff"', () => {
    expect(isHandoffNote('plain progress note')).toBe(false);
    expect(isHandoffNote('Discussed "leadHandoff" handling in update.ts')).toBe(false);
    expect(isHandoffNote('2026-12-25 04:00:00 UTC: plain stamped note')).toBe(false);
    expect(noteValue('')).toBeNull();
    expect(noteValue(undefined)).toBeNull();
  });

  it('detects handoff and retirement JSON wrappers with or without UTC stamp', () => {
    const retirement = JSON.stringify({ leadHandoff: null, note: 'done' });
    const stamped = `2026-12-25 04:00:00 UTC: ${retirement}`;
    const handoff = JSON.stringify({ leadHandoff: { savedNextAction: 'ship' } });
    expect(isHandoffNote(retirement)).toBe(true);
    expect(isHandoffNote(stamped)).toBe(true);
    expect(isHandoffNote(handoff)).toBe(true);
    expect(isHandoffValue(noteValue(stamped))).toBe(true);
    expect(isHandoffValue({ other: 1 })).toBe(false);
  });
});
