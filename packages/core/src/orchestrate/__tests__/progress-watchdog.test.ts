/**
 * Worker progress watchdog (T14362): a stuck worker mails its lead exactly
 * once, a progressing worker is never flagged, and the patrol arms with
 * `brain.autoCapture` off.
 *
 * @task T14362
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleWatchdogStart,
  handleWatchdogStop,
  isProgressWatchdogActive,
} from '../../hooks/handlers/watchdog-hooks.js';
import {
  createProgressWatchdog,
  type WorkerProgressSnapshot,
  type WorkerStuckEvent,
} from '../progress-watchdog.js';

vi.mock('../../hooks/handlers/handler-helpers.js', () => ({
  isAutoCaptureEnabled: vi.fn(async () => false),
  isMissingBrainSchemaError: vi.fn(() => false),
}));

const MINUTE = 60_000;

function worker(over: Partial<WorkerProgressSnapshot> = {}): WorkerProgressSnapshot {
  return {
    workerId: 'agt_fixture',
    taskId: 'T9001',
    leadMailbox: 'lead@fixture',
    headSha: 'aaa',
    gatesUpdatedAt: null,
    manifestEntryId: null,
    ...over,
  };
}

function harness(snapshots: () => WorkerProgressSnapshot[]) {
  let clock = 0;
  const mailbox: WorkerStuckEvent[] = [];
  const watchdog = createProgressWatchdog({
    listWorkers: async () => snapshots(),
    sendStuck: async (event) => {
      mailbox.push(event);
    },
    now: () => clock,
    stuckAfterMs: 10 * MINUTE,
  });
  return {
    mailbox,
    async tickAt(minutes: number) {
      clock = minutes * MINUTE;
      return watchdog.tick();
    },
  };
}

describe('progress watchdog (T14362)', () => {
  it('AC1: a stuck fixture worker produces exactly one stuck event to the lead mailbox', async () => {
    const h = harness(() => [worker()]);
    for (let minute = 0; minute <= 60; minute += 1) await h.tickAt(minute);

    expect(h.mailbox).toHaveLength(1);
    expect(h.mailbox[0]).toMatchObject({
      workerId: 'agt_fixture',
      taskId: 'T9001',
      leadMailbox: 'lead@fixture',
      lastProgressAt: 0,
      idleMs: 10 * MINUTE,
    });
  });

  it('AC1: a failed send is retried on the next tick, then delivered once', async () => {
    let clock = 0;
    const delivered: WorkerStuckEvent[] = [];
    let failNext = true;
    const watchdog = createProgressWatchdog({
      listWorkers: async () => [worker()],
      sendStuck: async (event) => {
        if (failNext) {
          failNext = false;
          throw new Error('mbx down');
        }
        delivered.push(event);
      },
      now: () => clock,
      stuckAfterMs: 10 * MINUTE,
    });
    for (let minute = 0; minute <= 30; minute += 1) {
      clock = minute * MINUTE;
      await watchdog.tick();
    }
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.idleMs).toBe(11 * MINUTE);
  });

  it('AC3: a worker making progress is never flagged', async () => {
    let minute = 0;
    // A commit every 9 min, a gate write and a manifest entry in between:
    // every progress signal kind moves within the 10-minute threshold.
    const h = harness(() => [
      worker({
        headSha: `sha-${Math.floor(minute / 9)}`,
        gatesUpdatedAt: minute >= 20 ? 'gate-at-20' : null,
        manifestEntryId: minute >= 40 ? 'mft-40' : null,
      }),
    ]);
    for (; minute <= 120; minute += 1) await h.tickAt(minute);
    expect(h.mailbox).toHaveLength(0);
  });

  it('AC3: gate and manifest writes count as progress without any commit', async () => {
    let minute = 0;
    const h = harness(() => [
      worker({
        gatesUpdatedAt: `gate-${Math.floor(minute / 8)}`,
        manifestEntryId: minute >= 4 ? `mft-${Math.floor((minute - 4) / 8)}` : null,
      }),
    ]);
    for (; minute <= 60; minute += 1) await h.tickAt(minute);
    expect(h.mailbox).toHaveLength(0);
  });

  it('re-arms after fresh progress: a second stall mails once more', async () => {
    let sha = 'aaa';
    const h = harness(() => [worker({ headSha: sha })]);
    for (let minute = 0; minute <= 20; minute += 1) await h.tickAt(minute);
    sha = 'bbb';
    for (let minute = 21; minute <= 45; minute += 1) await h.tickAt(minute);
    expect(h.mailbox.map((e) => e.lastProgressAt)).toEqual([0, 21 * MINUTE]);
  });

  describe('AC2: runs with brain.autoCapture off', () => {
    const END = {
      timestamp: new Date().toISOString(),
      sessionId: 's',
      duration: 0,
      tasksCompleted: [],
    };
    const root = '/tmp/t14362-progress-watchdog-fixture';
    afterEach(async () => {
      await handleWatchdogStop(root, END);
    });

    it('SessionStart arms the progress patrol while auto-capture is disabled', async () => {
      const { isAutoCaptureEnabled } = await import('../../hooks/handlers/handler-helpers.js');
      await handleWatchdogStart(root, {
        timestamp: new Date().toISOString(),
        sessionId: 's',
        name: 'fixture',
        scope: 'global',
      });
      expect(await isAutoCaptureEnabled(root)).toBe(false);
      expect(isProgressWatchdogActive(root)).toBe(true);

      await handleWatchdogStop(root, END);
      expect(isProgressWatchdogActive(root)).toBe(false);
    });
  });
});
