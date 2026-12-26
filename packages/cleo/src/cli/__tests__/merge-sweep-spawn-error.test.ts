/**
 * The detached sweep child has an 'error' listener (T14827): a failed spawn never crashes the
 * review command that asked for a best-effort refresh.
 *
 * @task T14827
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const children: EventEmitter[] = [];
vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    children.push(child);
    process.nextTick(() => child.emit('spawn'));
    return child;
  },
}));
vi.mock('@cleocode/core/tasks/merge-close.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/merge-close.js')>()),
  lazySweepBlockedReason: async () => null,
}));

import { startMergeSweep } from '../merge-sweep-spawn.js';

describe('startMergeSweep spawn failure (T14827)', () => {
  it('retains an error listener after the child announces a successful spawn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sweep-error-'));
    try {
      mkdirSync(join(root, '.cleo'), { recursive: true });
      writeFileSync(
        join(root, '.cleo', 'project-context.json'),
        JSON.stringify({ evidence: { ciSatisfies: true } }),
      );
      const res = await startMergeSweep(root, {
        throttled: false,
        command: 'review',
        prNumber: 7,
        deps: {
          env: { GH_TOKEN: 'x' },
          cwd: root,
          execPath: 'node-missing',
          script: '/cli/index.js',
        },
      });
      expect(res).toEqual({ started: true });
      expect(children).toHaveLength(1);
      expect(children[0]?.listenerCount('error')).toBeGreaterThan(0);
      expect(() => children[0]?.emit('error', new Error('late child error'))).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
