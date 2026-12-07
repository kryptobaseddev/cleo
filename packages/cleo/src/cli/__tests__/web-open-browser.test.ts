/**
 * Regression test: `openBrowser` must survive a missing opener binary.
 *
 * A missing `xdg-open` / `open` is reported asynchronously as an `'error'`
 * event on the child process, which `try/catch` cannot catch. Without an
 * `'error'` listener the event is rethrown and crashes the CLI.
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { openBrowser } from '../commands/web.js';

describe('openBrowser with a missing opener', () => {
  afterEach(() => {
    spawnMock.mockReset();
  });

  it.each(['linux', 'darwin', 'win32'] as const)(
    'does not crash when the %s opener emits ENOENT',
    (platform) => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      spawnMock.mockReturnValue(child);
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        openBrowser('http://127.0.0.1:7777');
      } finally {
        Object.defineProperty(process, 'platform', original as PropertyDescriptor);
      }
      expect(spawnMock).toHaveBeenCalledTimes(1);
      const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      // EventEmitter throws on an 'error' event with no listener, as a real child does.
      expect(() => child.emit('error', enoent)).not.toThrow();
    },
  );
});
