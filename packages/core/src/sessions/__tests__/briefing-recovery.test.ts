/**
 * Bounded recovery-section reads for `cleo briefing inject` (T15051).
 *
 * @task T15051
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const computeBriefingRecoverySection = vi.fn();
vi.mock('../briefing.js', () => ({ computeBriefingRecoverySection }));
vi.mock('../handoff.js', () => ({ getProjectHandoff: computeBriefingRecoverySection }));

import {
  briefingRecoveryCommand,
  isBriefingRecoverySection,
  readBriefingRecoverySection,
  withheldRecoveryCommands,
} from '../briefing-recovery.js';

describe('briefing recovery sections (T15051)', () => {
  beforeEach(() => computeBriefingRecoverySection.mockReset());

  it('T15585 maps an old input position after a blank without marking the later instruction', async () => {
    const first = 'a'.repeat(500);
    const before = {
      truncated: true,
      step: 2,
      originalChars: 520,
      count: 1,
      limit: 500,
      warning: 'Step 2 shortened',
    };
    const row = {
      sessionId: 'ses_old',
      nextAction: first,
      nextActionTruncation: before,
      continuation: { nextActions: [first, 'Report'] },
    };
    computeBriefingRecoverySection.mockResolvedValue({ sessionsRead: 1, workstreams: [row] });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff');
    const saved = JSON.parse(read.content!).workstreams[0];
    expect(saved.continuation.nextActions).toEqual([
      expect.stringContaining('[clipped: 500 of 520 characters.'),
      'Report',
    ]);
    expect(saved.nextActionTruncation.step).toBe(1);
    expect(saved.nextActionTruncation.warning).not.toContain('Step 2');
    expect(before.step).toBe(2);
  });

  it('T15585 never guesses a legacy position when multiple prefixes are possible', async () => {
    const before = { step: 3, count: 1, originalChars: 529, truncated: true, limit: 500 };
    const row = {
      sessionId: 'ses_ambiguous',
      nextActionTruncation: before,
      continuation: { nextActions: ['a'.repeat(500), 'b'.repeat(500), 'Report'] },
    };
    computeBriefingRecoverySection.mockResolvedValue({ sessionsRead: 1, workstreams: [row] });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff');
    const saved = JSON.parse(read.content!).workstreams[0];
    expect(saved.continuation.nextActions).toEqual([
      expect.stringContaining('possibly clipped'),
      expect.stringContaining('possibly clipped'),
      'Report',
    ]);
    expect(saved.nextActionTruncation).toBeUndefined();
  });

  it('T15585 keeps distinct steps with equal prefixes and marks only the recorded position', async () => {
    const prefix = 'x'.repeat(500);
    const cut = { step: 2, originalChars: 520 };
    const row = {
      sessionId: 'ses_new',
      nextAction: prefix,
      nextActionTruncation: { ...cut, steps: [cut], count: 1 },
      continuation: { nextActions: [prefix, prefix, 'Report'] },
    };
    computeBriefingRecoverySection.mockResolvedValue({ sessionsRead: 1, workstreams: [row] });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff');
    const saved = JSON.parse(read.content!).workstreams[0];
    expect(saved.continuation.nextActions).toEqual([
      prefix,
      expect.stringContaining('[clipped: 500 of 520 characters.'),
      'Report',
    ]);
    expect(saved.nextAction).toBe(prefix);
  });

  it('T15585 keeps step two and its warning together across full and capped reads', async () => {
    const second = 'x'.repeat(500);
    const original = {
      key: 'task:T1',
      sessionId: 'ses_1',
      nextAction: 'Check first',
      note: 'Keep this',
      nextActionTruncation: { truncated: true, step: 2, originalChars: 551, count: 1, limit: 500 },
      continuation: {
        nextActions: ['Check first', second],
        blockers: ['Wait'],
        changedWork: ['Changed'],
        branches: ['b'.repeat(9000)],
      },
    };
    computeBriefingRecoverySection.mockResolvedValue({
      workstreams: [original],
      sessionsRead: 1,
      history: [original],
    });
    for (const full of [false, true]) {
      const result = await readBriefingRecoverySection('/p', 'projectHandoff', { full });
      const row = JSON.parse(result.content!).workstreams[0];
      expect(result.truncated).toBe(!full);
      expect(row.continuation.nextActions).toEqual([
        'Check first',
        second +
          ' [clipped: 500 of 551 characters. Check cleo session status --session ses_1 --full]',
      ]);
      if (full) expect(JSON.parse(result.content!).history[0]).toEqual(row);
      expect(row.continuation.blockers).toEqual(['Wait']);
      expect(row.note).toBe('Keep this');
    }
    const tight = await readBriefingRecoverySection('/p', 'projectHandoff', { tokenBound: 205 });
    expect(JSON.parse(tight.content!).workstreams[0].continuation.nextActions).toEqual([
      'Check first',
      expect.stringContaining('step 2 clipped'),
    ]);
    expect(original.continuation.nextActions[1]).toBe(second);
  });

  it('reserves actions across the window before spending the cap on large values', async () => {
    const workstreams = Array.from({ length: 20 }, (_, i) => ({
      key: 'task:T' + i,
      sessionId: 'ses_' + i,
      note: '界'.repeat(4000),
      nextAction: 'Review ' + i,
      actionPrStatus: 'unknown',
      continuation: { blockers: ['Hold ' + i], refs: ['D' + i], changedWork: ['x'.repeat(9000)] },
    }));
    computeBriefingRecoverySection.mockResolvedValue({ workstreams });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff');
    expect(Buffer.byteLength(read.content ?? '')).toBeLessThanOrEqual(8000);
    const rows = JSON.parse(read.content ?? '').workstreams;
    expect(rows).toHaveLength(workstreams.length);
    for (const [i, row] of workstreams.entries()) {
      expect(rows[i]).toMatchObject({
        sessionId: row.sessionId,
        nextAction: row.nextAction,
        actionPrStatus: 'unknown',
        continuation: { blockers: row.continuation.blockers, refs: row.continuation.refs },
      });
      expect(rows[i]).not.toHaveProperty('note');
    }
  });

  it('shortens a large section to the bound as valid JSON and points at the uncut record', async () => {
    computeBriefingRecoverySection.mockResolvedValue({
      workstreams: Array.from({ length: 40 }, (_, i) => ({
        id: `ses_${i}`,
        note: 'h'.repeat(500),
      })),
    });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff', { tokenBound: 500 });
    expect(read.truncated).toBe(true);
    expect(read.totalTokens).toBeGreaterThan(5000);
    const parsed = JSON.parse(read.content ?? '');
    expect(parsed._capped.fullView).toBe('cleo briefing inject --section projectHandoff --full');
    expect(Buffer.byteLength(read.content ?? '', 'utf8')).toBeLessThanOrEqual(2000);
    expect(read.full).toBe('cleo briefing inject --section projectHandoff --full');
  });

  it('passes the scope through and repeats it in the pointer', async () => {
    computeBriefingRecoverySection.mockResolvedValue({ id: 'ses_1' });
    const read = await readBriefingRecoverySection('/p', 'lastSession', {
      full: true,
      scope: 'epic:T1',
    });
    expect(computeBriefingRecoverySection).toHaveBeenCalledWith('/p', 'lastSession', 'epic:T1');
    expect(read).toMatchObject({ truncated: false, tokenBound: null });
    expect(JSON.parse(read.content ?? '')).toEqual({ id: 'ses_1' });
    expect(read.full).toBe('cleo briefing inject --section lastSession --scope epic:T1 --full');
  });

  it('returns null content when the briefing has no such section', async () => {
    computeBriefingRecoverySection.mockResolvedValue(null);
    const none = await readBriefingRecoverySection('/p', 'resume');
    expect(none).toMatchObject({ content: null, truncated: false, totalTokens: 0 });
  });

  it('T16671 gives a scoped plan read only when every plan line was lost', () => {
    const plans = { count: 11, lines: ['Recovery (T15098, draft): cleo docs fetch recovery'] };
    const original = { resume: { plans } };
    const cut = { _capped: { trimmed: ['/'] }, resume: { goal: { goal: 't15098' } } };
    expect(withheldRecoveryCommands(cut, undefined, original)?.['plans']).toBe(
      'cleo briefing --field /data/resume/plans',
    );
    const noLines = { ...cut, resume: { plans: { ...plans, lines: [] } } };
    expect(withheldRecoveryCommands(noLines, 'epic:T1', original)?.['plans']).toBe(
      'cleo briefing --field /data/resume/plans --scope=epic:T1',
    );
    expect(
      withheldRecoveryCommands({ ...cut, ...original }, undefined, original),
    ).not.toHaveProperty('plans');
    expect(withheldRecoveryCommands(cut, undefined, { resume: {} })).not.toHaveProperty('plans');
  });

  it('names the inject command for each withheld or byte-capped recovery section only', () => {
    expect(
      withheldRecoveryCommands({
        _withheld: { memoryContext: 2267, openBugs: 10, lastSession: 5 },
      }),
    ).toEqual({
      lastSession: briefingRecoveryCommand('lastSession'),
      memoryContext: 'cleo briefing inject --section memoryContext',
    });
    expect(
      withheldRecoveryCommands(
        { _capped: { trimmed: ['/projectHandoff/workstreams', '/nextTasks'] } },
        'epic:T1',
      ),
    ).toEqual({ projectHandoff: 'cleo briefing inject --section projectHandoff --scope epic:T1' });
    expect(Object.keys(withheldRecoveryCommands({ _capped: { trimmed: ['/'] } }) ?? {})).toEqual([
      'projectHandoff',
      'lastSession',
      'resume',
      'memoryContext',
    ]);
    expect(withheldRecoveryCommands({ _withheld: { openBugs: 10 } })).toBeNull();
    expect(isBriefingRecoverySection('task-creation')).toBe(false);
  });
});
