/**
 * Bounded recovery-section reads for `cleo briefing inject` (T15051).
 *
 * @task T15051
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const computeBriefing = vi.fn();
vi.mock('../briefing.js', () => ({ computeBriefing }));

import {
  briefingRecoveryCommand,
  isBriefingRecoverySection,
  readBriefingRecoverySection,
  withheldRecoveryCommands,
} from '../briefing-recovery.js';

describe('briefing recovery sections (T15051)', () => {
  beforeEach(() => computeBriefing.mockReset());

  it('cuts a large section to the token bound and points at the uncut record', async () => {
    computeBriefing.mockResolvedValue({ projectHandoff: { note: 'h'.repeat(20_000) } });
    const read = await readBriefingRecoverySection('/p', 'projectHandoff', { tokenBound: 100 });
    expect(read.truncated).toBe(true);
    expect(read.content).toHaveLength(400);
    expect(read.totalTokens).toBeGreaterThan(5000);
    expect(read.full).toBe('cleo briefing inject --section projectHandoff --full');
  });

  it('prints the whole section with full, and null when the briefing has none', async () => {
    computeBriefing.mockResolvedValue({ lastSession: { id: 'ses_1' }, resume: undefined });
    const full = await readBriefingRecoverySection('/p', 'lastSession', { full: true });
    expect(full).toMatchObject({ truncated: false, tokenBound: null });
    expect(JSON.parse(full.content ?? '')).toEqual({ id: 'ses_1' });
    const none = await readBriefingRecoverySection('/p', 'resume');
    expect(none).toMatchObject({ content: null, truncated: false, totalTokens: 0 });
  });

  it('names the inject command for each withheld recovery section only', () => {
    expect(withheldRecoveryCommands({ memoryContext: 2267, openBugs: 10, lastSession: 5 })).toEqual(
      {
        lastSession: briefingRecoveryCommand('lastSession'),
        memoryContext: 'cleo briefing inject --section memoryContext',
      },
    );
    expect(withheldRecoveryCommands({ openBugs: 10 })).toBeNull();
    expect(withheldRecoveryCommands(undefined)).toBeNull();
    expect(isBriefingRecoverySection('task-creation')).toBe(false);
  });
});
