/**
 * Cross-platform contract tests for {@link getWarmSocketPath} (T15741).
 *
 * Ensures the warm socket lives under a hash-shortened runtime directory
 * strictly under 64 UTF-8 bytes on every platform (macOS, Linux, Windows),
 * regardless of `CLEO_HOME` length.
 *
 * @task T15741
 */

import { describe, expect, it } from 'vitest';
import { getWarmSocketKey, getWarmSocketPath, WARM_SOCKET_MAX_BYTES } from '../cleo-paths.js';

describe('getWarmSocketPath (T15741)', () => {
  const longMacHome =
    '/Users/some-very-long-username/Library/Application Support/cleo/nested/worktree/sandbox/home';

  it('stays strictly under 64 bytes on macOS even for long CLEO_HOME', () => {
    const sock = getWarmSocketPath(longMacHome, {
      platform: 'darwin',
      xdgRuntimeDir: '',
      uid: 501,
    });
    expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
    expect(sock).toMatch(/^\/tmp\/cleo-w-501-[0-9a-f]{12}\/warm\.sock$/);
  });

  it('normalizes trailing path separators to the same socket path', () => {
    const a = getWarmSocketPath(longMacHome, { platform: 'darwin', xdgRuntimeDir: '', uid: 501 });
    const b = getWarmSocketPath(`${longMacHome}/`, {
      platform: 'darwin',
      xdgRuntimeDir: '',
      uid: 501,
    });
    expect(a).toBe(b);
  });

  it('uses short XDG_RUNTIME_DIR on Linux when result stays under 64 bytes', () => {
    const sock = getWarmSocketPath(longMacHome, {
      platform: 'linux',
      xdgRuntimeDir: '/run/user/1000',
      uid: 1000,
    });
    expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
    expect(sock).toMatch(/^\/run\/user\/1000\/cleo-w-[0-9a-f]{12}\/warm\.sock$/);
  });

  it('falls back to /tmp when XDG_RUNTIME_DIR would reach 64 bytes', () => {
    const sock = getWarmSocketPath(longMacHome, {
      platform: 'linux',
      xdgRuntimeDir: '/var/folders/very-long-prefix/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/T',
      uid: 501,
    });
    expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
    expect(sock).toMatch(/^\/tmp\/cleo-w-501-[0-9a-f]{12}\/warm\.sock$/);
  });

  it('returns a short Windows named pipe under 64 bytes', () => {
    const sock = getWarmSocketPath(
      'C:\\Users\\VeryLongUsername\\AppData\\Local\\cleo\\Data\\nested\\home',
      { platform: 'win32' },
    );
    expect(Buffer.byteLength(sock, 'utf8')).toBeLessThan(WARM_SOCKET_MAX_BYTES);
    expect(sock).toMatch(/^\\\\\.\\pipe\\cleo-w-[0-9a-f]{12}$/);
  });

  it('isolates distinct CLEO_HOME paths to distinct sockets', () => {
    const a = getWarmSocketPath('/tmp/home-a', { platform: 'darwin', xdgRuntimeDir: '', uid: 501 });
    const b = getWarmSocketPath('/tmp/home-b', { platform: 'darwin', xdgRuntimeDir: '', uid: 501 });
    expect(a).not.toBe(b);
  });

  it('derives distinct 12-hex socket keys for different XDG vs /tmp sockets (T15741)', () => {
    const xdgSock = getWarmSocketPath(longMacHome, {
      platform: 'linux',
      xdgRuntimeDir: '/run/user/1000',
      uid: 1000,
    });
    const tmpSock = getWarmSocketPath(longMacHome, {
      platform: 'linux',
      xdgRuntimeDir: '',
      uid: 1000,
    });
    const k1 = getWarmSocketKey(xdgSock);
    const k2 = getWarmSocketKey(tmpSock);
    expect(k1).toMatch(/^[0-9a-f]{12}$/);
    expect(k2).toMatch(/^[0-9a-f]{12}$/);
    expect(k1).not.toBe(k2);
  });
});
