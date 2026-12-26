import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownProcessGroup } from '../../resources/safe-signal.js';
import { reportWorktreeCensus } from '../census.js';

// T14909 AC2: the census stop path group-kills its scan child. If that child's pid were unsafe (here the
// test's own process group), the kill must be refused and nothing may be signalled to the group.
const spawned = vi.hoisted(() => ({ pid: 0, child: undefined as unknown }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: () => spawned.child,
  };
});

/** A fake detached child whose pid is the test's own process group: signalling -pid would hit the runner. */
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

describe.skipIf(process.platform === 'win32')('census stop path group-kill guard (T14909)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a cancelled census whose child pid is this process group signals no group', async () => {
    const own = ownProcessGroup();
    expect(own).not.toBeNull();
    const child = fakeChild(own as number);
    spawned.child = child;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const dir = mkdtempSync(join(tmpdir(), 'census-guard-'));
    const controller = new AbortController();
    try {
      const run = reportWorktreeCensus({ recordDir: dir }, controller.signal, () => {});
      setTimeout(() => controller.abort(), 50);
      await run;
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const groupSignals = kill.mock.calls.filter((c) => (c[0] as number) < 0 && c[1] !== 0);
    expect(groupSignals).toEqual([]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
