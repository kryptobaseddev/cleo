/**
 * Leaf contract tests for `handoff-note.ts` (T15739).
 *
 * Ensures `isHandoffNote`, `parseLeadCheckpointNote`, and `newestLeadHandoff`
 * stay in a leaf module with no session, checkpoint, or zod imports so plain
 * `cleo update --note` writes never pull `resume-lead` or `lead-checkpoint`.
 *
 * @task T15739
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isHandoffNote,
  isHandoffValue,
  newestLeadHandoff,
  noteValue,
  parseLeadCheckpointNote,
} from '../handoff-note.js';

const HEAD_SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

describe('handoff-note leaf helpers (T15739)', () => {
  it('stays a leaf with no session, checkpoint, store, or zod imports', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'handoff-note.ts'), 'utf8');
    const imports = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    expect(imports).toEqual([
      '@cleocode/contracts/resume.js',
      '@cleocode/contracts/status-registry.js',
    ]);
    expect(source).toContain("import type { LeadQueueItem } from '@cleocode/contracts/resume.js'");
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

  it('parses valid PR and task handoffs and enforces strict payload keys', () => {
    const prNote = JSON.stringify({
      rootNotes: { T2: 3 },
      queueDigest: DIGEST,
      unverified: true,
      leadHandoff: {
        sourceTaskIds: ['T1', 'T2'],
        prNumber: 42,
        revisionSha: HEAD_SHA,
        receiptId: 'rcpt-1',
        blockers: ['CI pending'],
        savedNextAction: 'Merge PR #42',
        savedPrQueue: {
          source: 'declared',
          entries: [[42, HEAD_SHA, 'awaiting-review']],
        },
      },
    });
    expect(parseLeadCheckpointNote(prNote)).toEqual({
      rootNotes: { T2: 3 },
      queueDigest: DIGEST,
      leadHandoff: {
        sourceTaskIds: ['T1', 'T2'],
        prNumber: 42,
        revisionSha: HEAD_SHA,
        receiptId: 'rcpt-1',
        blockers: ['CI pending'],
        savedNextAction: 'Merge PR #42',
        savedPrQueue: {
          source: 'declared',
          entries: [[42, HEAD_SHA, 'awaiting-review']],
        },
      },
    });

    const taskNote = JSON.stringify({
      rootNotes: { bad: -1 },
      leadHandoff: {
        kind: 'task',
        sourceTaskIds: ['T1', 'T9'],
        taskStatus: 'active',
        taskUpdatedAt: '2026-12-25T00:00:00.000Z',
        blockers: [],
        savedNextAction: 'Finish T9',
      },
    });
    // Invalid rootNotes falls back to undefined (matching Zod .optional().catch(undefined)).
    expect(parseLeadCheckpointNote(taskNote)).toEqual({
      leadHandoff: {
        kind: 'task',
        sourceTaskIds: ['T1', 'T9'],
        taskStatus: 'active',
        taskUpdatedAt: '2026-12-25T00:00:00.000Z',
        blockers: [],
        savedNextAction: 'Finish T9',
      },
    });

    // Extra keys inside leadHandoff fail strict validation.
    const extraKey = JSON.stringify({
      leadHandoff: {
        sourceTaskIds: ['T1', 'T2'],
        prNumber: 42,
        revisionSha: HEAD_SHA,
        receiptId: 'rcpt-1',
        blockers: [],
        savedNextAction: 'Merge',
        extra: true,
      },
    });
    expect(parseLeadCheckpointNote(extraKey)).toBeNull();
  });

  it('finds newestLeadHandoff matching taskId and stops on explicit retirement', () => {
    const valid = JSON.stringify({
      leadHandoff: {
        sourceTaskIds: ['T1', 'T2'],
        prNumber: 1,
        revisionSha: HEAD_SHA,
        receiptId: 'r-1',
        blockers: [],
        savedNextAction: 'Review PR #1',
      },
    });
    const retired = JSON.stringify({ leadHandoff: null });
    expect(newestLeadHandoff('T1', [valid, 'plain prose mentioning "leadHandoff"'])).toMatchObject({
      noteNumber: 1,
      saved: { prNumber: 1, savedNextAction: 'Review PR #1' },
    });
    expect(newestLeadHandoff('T2', [valid])).toBeNull();
    expect(newestLeadHandoff('T1', [valid, retired])).toBeNull();
  });

  // V: the verified lead. N: known not the lead. U: nobody could say. O: from before classes. R: retired.
  it.each([
    ['V', { by: 1 }],
    ['VN', { by: 1, beside: 2 }],
    ['VNN', { by: 1, beside: 3 }],
    ['VNV', { by: 3 }],
    ['VU', { by: 2, verified: 1 }],
    ['VUU', { by: 3, verified: 1 }],
    ['VUN', { by: 2, beside: 3, verified: 1 }],
    ['VNU', { by: 3, verified: 1 }],
    ['VUV', { by: 3 }],
    ['VO', { by: 1, beside: 2 }],
    ['O', { by: 1 }],
    ['OO', { by: 2 }],
    ['N', { by: 1 }],
    ['NN', { by: 2 }],
    ['NU', { by: 2 }],
    ['UN', { by: 1, beside: 2 }],
    ['VRN', { by: 3 }],
    ['VNR', null],
  ])('follows one handoff of %s and names the others (T16164)', (saves, expected) => {
    const notes = [...saves].map((kind, i) =>
      JSON.stringify({
        leadHandoff:
          kind === 'R'
            ? null
            : {
                sourceTaskIds: ['T1', 'T2'],
                prNumber: 1,
                revisionSha: HEAD_SHA,
                receiptId: 'r-1',
                blockers: [],
                savedNextAction: `Action ${i + 1}`,
              },
        ...(kind === 'N' && { seat: 'beside', unverified: true }),
        ...(kind === 'U' && { seat: 'provisional', unverified: true }),
        ...(kind === 'O' && { unverified: true }),
      }),
    );
    const found = newestLeadHandoff('T1', notes);
    expect(
      found && {
        by: found.noteNumber,
        ...(found.newer && { beside: found.newer.noteNumber }),
        ...(found.lastVerified && { verified: found.lastVerified.noteNumber }),
      },
    ).toEqual(expected);
    if (found) expect(!!found.unverified).toBe(saves[found.noteNumber - 1] !== 'V');
  });
});
