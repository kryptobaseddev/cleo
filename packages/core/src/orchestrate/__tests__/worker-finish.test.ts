/**
 * Ending a finished task's worker (T14805): leases, queue place and process group, run
 * twice safely, never signalling the caller, an ancestor or a reused pid.
 */
import { describe, expect, it, vi } from 'vitest';
import { type EndWorkerDeps, endTaskWorker } from '../worker-finish.js';

const STARTED = '2026-12-10T10:00:00.000Z';
const STARTED_MS = Date.parse(STARTED);

function fakes(over: Partial<EndWorkerDeps> = {}) {
  const signals: Array<[number, string]> = [];
  const exited: string[] = [];
  let open = [{ instanceId: 'i1', pid: 4001, pgid: 4001, startedAt: STARTED }];
  const deps: Partial<EndWorkerDeps> = {
    runningWorkers: async () => open,
    markExited: async (id) => {
      exited.push(id);
      open = open.filter((w) => w.instanceId !== id);
    },
    releaseLeases: vi.fn(() => 1),
    dequeue: vi.fn(() => true),
    processStartMs: () => STARTED_MS + 2000,
    isCallerOrAncestor: () => false,
    signal: (t, s) => signals.push([t, s]),
    now: () => STARTED_MS + 60_000,
    ...over,
  };
  return { deps, signals, exited };
}

describe('endTaskWorker (T14805)', () => {
  it('releases the leases, drops the queue place, signals the group and closes the record', async () => {
    const { deps, signals, exited } = fakes();
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(res.leasesReleased).toBe(1);
    expect(res.dequeued).toBe(true);
    expect(res.workersEnded).toEqual(['i1']);
    expect(signals).toEqual([[-4001, 'SIGTERM']]);
    expect(exited).toEqual(['i1']);
  });

  it('is idempotent: a second call finds nothing to end', async () => {
    const { deps, signals } = fakes();
    await endTaskWorker('T1', '/proj', deps);
    const again = await endTaskWorker('T1', '/proj', {
      ...deps,
      releaseLeases: () => 0,
      dequeue: () => false,
    });
    expect(again).toMatchObject({
      leasesReleased: 0,
      dequeued: false,
      workersEnded: [],
      signalled: [],
    });
    expect(signals).toHaveLength(1);
  });

  it('leaves the caller and its ancestors running (a worker that completes its own task)', async () => {
    const { deps, signals, exited } = fakes({ isCallerOrAncestor: () => true });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.leftRunning).toEqual([4001]);
    expect(exited).toEqual(['i1']);
  });

  it('never signals a reused pid whose start time differs from the worker record', async () => {
    const { deps, signals, exited } = fakes({ processStartMs: () => STARTED_MS + 3_600_000 });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.signalled).toEqual([]);
    expect(exited).toEqual(['i1']);
  });

  it('does not signal a process that is already gone', async () => {
    const { deps, signals, exited } = fakes({ processStartMs: () => null });
    await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(exited).toEqual(['i1']);
  });

  it('falls back to the pid when the record has no process group', async () => {
    const { deps, signals } = fakes({
      runningWorkers: async () => [{ instanceId: 'i2', pid: 5005, pgid: null, startedAt: STARTED }],
    });
    await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([[5005, 'SIGTERM']]);
  });

  it('never signals pid 1 or a missing pid', async () => {
    const { deps, signals } = fakes({
      runningWorkers: async () => [
        { instanceId: 'i3', pid: 1, pgid: 1, startedAt: STARTED },
        { instanceId: 'i4', pid: null, pgid: null, startedAt: STARTED },
      ],
    });
    const res = await endTaskWorker('T1', '/proj', deps);
    expect(signals).toEqual([]);
    expect(res.workersEnded).toEqual(['i3', 'i4']);
  });
});
