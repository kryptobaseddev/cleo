/**
 * install-daemon-service.mjs resolves its dirs through @cleocode/paths (T12602).
 *
 * The script carried a hand-copied env-paths fallback. Only the pure
 * `resolveDaemonPaths()` is exercised here: nothing is installed, loaded or
 * removed.
 *
 * @task T12602
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { _resetCleoPlatformPathsCache, getCleoPlatformPaths } from '@cleocode/paths';
import { afterEach, describe, expect, it, vi } from 'vitest';

const INSTALLER = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'scripts',
  'install-daemon-service.mjs',
);

interface DaemonPaths {
  logDir: string;
  logFile: string;
  systemdUnitFile: string | null;
  launchdPlistFile: string | null;
}

async function resolveDaemonPaths(): Promise<DaemonPaths> {
  const mod = (await import(INSTALLER)) as { resolveDaemonPaths: () => DaemonPaths };
  return mod.resolveDaemonPaths();
}

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

afterEach(() => {
  if (PLATFORM) Object.defineProperty(process, 'platform', PLATFORM);
  vi.unstubAllEnvs();
});

describe('install-daemon-service.mjs — @cleocode/paths SSoT (T12602)', () => {
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`${platform}: logDir is <getCleoPlatformPaths().log>/daemon`, async () => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\me\\AppData\\Local');
      expect((await resolveDaemonPaths()).logDir).toBe(join(getCleoPlatformPaths().log, 'daemon'));
    });
  }

  it('darwin: the launchd plist stays in ~/Library/LaunchAgents when CLEO_HOME moves the data dir', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.stubEnv('CLEO_HOME', '/opt/cleo-data');
    expect((await resolveDaemonPaths()).launchdPlistFile).toBe(
      join(homedir(), 'Library', 'LaunchAgents', 'io.cleocode.daemon.plist'),
    );
  });

  it('readGlobalAutoStart prefers getGlobalConfigPath() and falls back read-only to legacy (T15338)', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'cleo-daemon-autostart-'));
    try {
      const dataDir = join(scratch, 'cleo-data');
      const configDir = join(scratch, 'cleo-config');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      vi.stubEnv('CLEO_HOME', dataDir);
      vi.stubEnv('CLEO_CONFIG_HOME', configDir);
      _resetCleoPlatformPathsCache();

      const mod = (await import(INSTALLER)) as { readGlobalAutoStart: () => boolean };

      // Legacy data dir has autoStart:false, canonical config dir absent -> read-only fallback returns false.
      writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ daemon: { autoStart: false } }));
      expect(mod.readGlobalAutoStart()).toBe(false);

      // Canonical config dir overrides legacy (autoStart:true wins over legacy false).
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({ daemon: { autoStart: true } }),
      );
      expect(mod.readGlobalAutoStart()).toBe(true);

      // Canonical config dir sets autoStart:false -> returns false.
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({ daemon: { autoStart: false } }),
      );
      expect(mod.readGlobalAutoStart()).toBe(false);
    } finally {
      _resetCleoPlatformPathsCache();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
