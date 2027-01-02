/** Why changes wait at a full undo budget, in one line with one command (T16418, D5). */

import { describe, expect, it } from 'vitest';
import { describeUndoBudget, type UndoWaitingFacts, undoWaiting } from '../undo-waiting.js';

const facts: UndoWaitingFacts = {
  changes: 3,
  pushOn: true,
  disabled: null,
  reconcilePending: false,
  applyError: null,
  lastFailure: null,
};
const failed = (code: string, message: string) => ({
  at: '2026-12-29T00:00:00.000Z',
  code,
  message,
});

describe('undoWaiting', () => {
  it.each<[string, Partial<UndoWaitingFacts>, string, string | null]>([
    ['push off', { pushOn: false }, 'push is off', 'cleo sync enable push'],
    [
      'offline',
      { lastFailure: failed('E_NEXUS_UNREACHABLE', 'x') },
      'not be reached',
      'cleo cloud sync',
    ],
    [
      'refused',
      { lastFailure: failed('E_X', 'sync is held') },
      'E_X: sync is held',
      'cleo cloud sync',
    ],
    ['an apply that fails', { applyError: 'no such column' }, 'no such column', 'cleo cloud sync'],
    ['not compared yet', { reconcilePending: true }, 'not compared', 'cleo cloud sync'],
    ['sent, not confirmed', { changes: 0 }, 'not confirmed yet', 'cleo cloud sync'],
    [
      'off on purpose',
      {
        disabled: { at: '2026-12-28', by: 'a', sessionId: null, reason: 'incident' },
        pushOn: false,
      },
      'incident; leave it off',
      null,
    ],
  ])('names %s', (_name, more, reason, command) => {
    const waiting = undoWaiting({ ...facts, ...more });
    expect(waiting.reason).toContain(reason);
    expect(waiting.command).toBe(command);
    const line = describeUndoBudget({
      bytes: 9,
      budget: 10,
      state: 'warn',
      exceededAt: null,
      waiting,
    });
    expect(line).toContain(reason);
    expect(line).not.toMatch(/rebind|replica|new id/);
    if (command === null) expect(line).not.toContain('run `');
    else expect(line).toContain(`run \`${command}\``);
  });
});
