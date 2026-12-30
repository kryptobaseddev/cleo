import { describe, expect, it } from 'vitest';
import { replayTaskHolds, unshownHolds } from '../task-holds.js';

const STOP = '2026-12-26 10:00:00 UTC: STOP: no transfer';

describe('replayTaskHolds input (T15688)', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['malformed JSON', '["STOP'],
    ['JSON null', 'null'],
    ['a JSON object', '{"0":"STOP: no transfer"}'],
    ['a JSON string', '"STOP: no transfer"'],
    ['a number', 7],
    ['an object', { length: 0 }],
  ])('%s is unreadable, never "no holds"', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toEqual({
      standing: [],
      retired: [],
      unreadable: true,
      notes: [],
    });
  });

  it.each([
    ['stored', '[]'],
    ['parsed', []],
  ])('an empty %s list means no holds', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toMatchObject({ standing: [], unreadable: false });
  });

  it.each([
    ['stored', JSON.stringify([STOP, 'Progress'])],
    ['parsed', [STOP, 'Progress']],
  ])('reads a %s list', (_label, stored) => {
    expect(replayTaskHolds('T001', stored)).toMatchObject({
      standing: [{ noteNumber: 1, at: '2026-12-26T10:00:00.000Z', text: 'STOP: no transfer' }],
      unreadable: false,
    });
  });

  it('keeps the holds it can read beside an entry that is not text', () => {
    expect(replayTaskHolds('T001', JSON.stringify([7, STOP]))).toMatchObject({
      standing: [{ noteNumber: 2 }],
      unreadable: true,
    });
  });
});

/** A task checkpoint on T001 as it is stored. */
const checkpoint = (
  action: string,
  unverified: boolean,
  blockers: string[] = [],
  marks: { keepsHolds?: true } = {},
) =>
  `2026-12-26 11:00:00 UTC: ${JSON.stringify({
    leadHandoff: {
      kind: 'task',
      sourceTaskIds: ['T001', 'T002'],
      taskStatus: 'pending',
      taskUpdatedAt: '2026-12-26T10:59:00.000Z',
      blockers,
      savedNextAction: action,
    },
    ...marks,
    ...(unverified && { unverified: true }),
  })}`;

describe('a checkpoint never loses a hold (T15688)', () => {
  const QA = 'STOP: no transfer until the owner has checked the export';
  const saves: [hold: string, action: string, kept: boolean][] = [
    [QA, `Continue with the notes. The old line '${QA}' looks stale`, false],
    [QA, `Continue with the notes. '${QA}' looks stale`, false],
    [QA, 'STOP: no transfer', false],
    [QA, `${QA} and QA has signed`, false],
    [QA, `Continue.\n${QA}`, true],
    [QA, QA, true],
    ['STOP', 'Fix the STOPWATCH test', false],
    ['STOP deploy', 'Check the not STOP deploying message', false],
    ['STOP deploy', 'STOP deploying the canary', false],
    [`Progress.\n${QA}\nHOLD: keep the tag`, QA, false],
    [`Progress.\n${QA}\nHOLD: keep the tag`, `${QA}\nHOLD: keep the tag`, true],
  ];
  const cases = saves.flatMap(([hold, action, kept]) =>
    (['worker', 'lead'] as const).map((who) => ({ hold, action, kept, who })),
  );

  it.each(cases)('$who saves $action over $hold', ({ hold, action, kept, who }) => {
    const notes = [`2026-12-26 10:00:00 UTC: ${hold}`, 'HOLD: a second note'];
    const before = replayTaskHolds('T001', notes);
    const after = replayTaskHolds('T001', [...notes, checkpoint(action, who === 'worker')]);
    // Compared by source note, never by text: each one stands or is retired, never neither.
    const ids = (rows: readonly { noteNumber: number }[]) => rows.map((row) => row.noteNumber);
    const stands = ids(after.standing).filter((id) => id < 3);
    expect([...stands, ...ids(after.retired)].sort()).toEqual(ids(before.standing));
    if (who === 'worker') {
      // Key, note and author stay as they were. A save may only add.
      expect(after.standing.slice(0, 2)).toEqual(before.standing);
      expect(after.retired).toEqual([]);
    } else {
      expect(stands).toEqual(kept ? [1] : []);
      for (const row of after.retired)
        expect(row.retirement).toMatchObject({ noteNumber: 3, digest: expect.any(String) });
      if (kept) expect(after.standing).toEqual([{ ...before.standing[0], keptBy: 3 }]);
    }
  });

  it.each(cases)('a save from T16632 on: $who saves $action over $hold', ({
    hold,
    action,
    who,
  }) => {
    const notes = [`2026-12-26 10:00:00 UTC: ${hold}`, 'HOLD: a second note'];
    const before = replayTaskHolds('T001', notes).standing;
    const save = checkpoint(action, who === 'worker', ['HOLD: its own'], { keepsHolds: true });
    const after = replayTaskHolds('T001', [...notes, save, save.replace('its own', 'the next')]);
    expect(after.retired).toEqual([]);
    expect(after.standing.slice(0, before.length)).toMatchObject(before);
    const keys = after.standing.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(after.standing.map(({ text }) => text)).toEqual(
      expect.arrayContaining(['HOLD: its own', 'HOLD: the next']),
    );
  });

  it('a worker who repeats a STOP as a blocker does not become its author', () => {
    const notes = [`2026-12-26 10:00:00 UTC: ${QA}`, checkpoint('Go on', true, [QA])];
    const withdrawn = `2026-12-26 12:00:00 UTC: ${JSON.stringify({ leadHandoff: null })}`;
    for (const stored of [notes, [...notes, withdrawn]])
      expect(replayTaskHolds('T001', stored)).toMatchObject({
        standing: [{ noteNumber: 1, key: expect.stringMatching(/^note:/) }],
        retired: [],
      });
  });

  it.each([
    ['after the save that repeats it', '2026-12-26T11:30:00.000Z', []],
    ['before the save that repeats it', '2026-12-26T10:30:00.000Z', [2]],
  ])('a command %s', (_when, at, standing) => {
    const notes = [`2026-12-26 10:00:00 UTC: ${QA}`, checkpoint('Go on', false, [QA])];
    const key = replayTaskHolds('T001', notes).standing[0]?.key ?? '';
    const after = replayTaskHolds('T001', notes, new Map([[key, { at, reason: 'Checked' }]]));
    expect(after.retired).toMatchObject([{ noteNumber: 1, retirement: { reason: 'Checked' } }]);
    expect(after.standing.map((hold) => hold.noteNumber)).toEqual(standing);
  });
});

describe('unshownHolds (T15688)', () => {
  const hold = { taskId: 'T001', noteNumber: 1, text: 'STOP deploy' };
  it.each([
    ['a sentence that mentions it', { text: "The line 'STOP deploy' looks stale" }, 1],
    ['another hold that contains it', { text: 'STOP deploying the canary' }, 1],
    ['a later note that mentions it', { taskId: 'T001', noteNumber: 2, text: 'No STOP deploy' }, 1],
    ['the whole instruction', { text: 'Go on. STOP deploy' }, 0],
    ['its own note', { taskId: 'T001', noteNumber: 1, text: '{"text":"STOP deploy"}' }, 0],
  ])('%s', (_label, shown, count) => {
    expect(unshownHolds([hold], [shown])).toBe(count);
  });
});
