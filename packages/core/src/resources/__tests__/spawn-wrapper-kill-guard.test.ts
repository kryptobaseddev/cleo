import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// T14909 AC2: spawn-wrapper's two group kills (captureWrapped terminate, parser worker stop) must refuse
// a child pid that is this process's own group, and stop the child itself instead.
const spawned = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: () => spawned.child };
});

import { ownProcessGroup } from '../safe-signal.js';
import {
  _forceSystemdRunAvailable,
  captureWrapped,
  createParserExecutionPort,
} from '../spawn-wrapper.js';

function fakeChild(pid: number): EventEmitter & Record<string, unknown> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stream = () =>
    Object.assign(new EventEmitter(), { destroy: () => undefined, setEncoding: () => undefined });
  Object.assign(child, {
    pid,
    stdin: stream(),
    stdout: stream(),
    stderr: stream(),
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => {
      setTimeout(() => child.emit('close', null, 'SIGKILL'), 5);
      return true;
    }),
    unref: () => undefined,
    ref: () => undefined,
    send: () => true,
    disconnect: () => undefined,
  });
  return child;
}

describe.skipIf(process.platform === 'win32')('spawn-wrapper group-kill guard (T14909)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('captureWrapped: a deadline stop whose child pid is this process group signals no group', async () => {
    _forceSystemdRunAvailable(false);
    const own = ownProcessGroup();
    expect(own).not.toBeNull();
    const child = fakeChild(own as number);
    spawned.child = child;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await captureWrapped(process.execPath, ['-e', '0'], {
      cwd: tmpdir(),
      env: {},
      execution: { deadlineAt: Date.now() + 150 },
    });
    expect(kill.mock.calls.filter((c) => (c[0] as number) < 0 && c[1] !== 0)).toEqual([]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('parser worker stop: a child pid that is this process group signals no group', async () => {
    _forceSystemdRunAvailable(false);
    const own = ownProcessGroup();
    const child = fakeChild(own as number);
    spawned.child = child;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'parser-guard-'));
    const path = join(dir, 'worker.mjs');
    writeFileSync(path, '');
    try {
      const handle = createParserExecutionPort().spawn(path, { workerHeapMb: 32 });
      await handle.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(kill.mock.calls.filter((c) => (c[0] as number) < 0 && c[1] !== 0)).toEqual([]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
