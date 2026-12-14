import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HookInvocation } from '@cleocode/contracts/project-hooks.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// T14909 AC2: a project hook that times out is group-killed. A child pid that is this process's own
// group must be refused, and the child itself stopped instead.
const spawned = vi.hoisted(() => ({ child: undefined as unknown }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: () => spawned.child };
});
vi.mock('../release-gate.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../release-gate.js')>();
  return { ...mod, hooksV1Released: () => true };
});

import { ownProcessGroup } from '../../resources/safe-signal.js';
import { executeProjectHooks } from '../project-runner.js';
import { activateProjectHooks, resolveProjectHookContext } from '../project-state.js';

function fakeChild(pid: number): EventEmitter & Record<string, unknown> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stream = () =>
    Object.assign(new EventEmitter(), {
      destroy: () => undefined,
      setEncoding: () => undefined,
      end: () => undefined,
      write: () => true,
    });
  Object.assign(child, {
    pid,
    stdin: stream(),
    stdout: stream(),
    stderr: stream(),
    kill: vi.fn(() => true),
    unref: () => undefined,
  });
  return child;
}

describe.skipIf(process.platform === 'win32')(
  'project-runner hook timeout group-kill guard (T14909)',
  () => {
    let root: string;
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'cleo-hook-guard-')));
      execFileSync('git', ['init', '-q', root]);
      await mkdir(join(root, '.cleo'));
      await writeFile(join(root, 'handler.mjs'), 'setInterval(() => {}, 1000);');
      await writeFile(
        join(root, '.cleo/hooks.json'),
        JSON.stringify({
          schemaVersion: 1,
          hooks: [
            {
              id: 'slow',
              owner: 'project',
              bindings: [{ source: 'git', event: 'pre-push' }],
              executable: 'node',
              handler: 'handler.mjs',
              args: [],
              dependencies: [],
              timeoutMs: 150,
              checkerErrorPolicy: 'warn',
            },
          ],
        }),
      );
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    });

    it('a timed-out hook whose child pid is this process group signals no group', async () => {
      await activateProjectHooks(root);
      const own = ownProcessGroup();
      expect(own).not.toBeNull();
      const child = fakeChild(own as number);
      spawned.child = child;
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
      const context = resolveProjectHookContext(root);
      const invocation: HookInvocation = {
        schemaVersion: 1,
        projectRoot: root,
        gitCommonDir: context.gitCommonDir,
        source: 'git',
        event: 'pre-push',
      };
      const outcomes = await executeProjectHooks(invocation);
      expect(kill.mock.calls.filter((c) => (c[0] as number) < 0 && c[1] !== 0)).toEqual([]);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    });
  },
);
