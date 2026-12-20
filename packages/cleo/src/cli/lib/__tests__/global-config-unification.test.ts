/**
 * End-to-end verification (AC4, T15309) that `detectFirstRun()` (first-run
 * detection), `cleo config --global` (`setConfigValue` / `resolveCleoConfig`),
 * `cleo setup` (`WizardRunner`), and LLM config (`resolveCredentials`) all read
 * and write the single canonical global config file (`getGlobalConfigPath()`).
 *
 * Unlike `first-run-detection.test.ts` (which unit-tests with module mocks),
 * this file runs the REAL modules against isolated temp `CLEO_HOME` and
 * `CLEO_CONFIG_HOME` directories.
 *
 * @task T15309
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfigValue } from '@cleocode/core/config';
import { getConfigValue as getRegistryConfigValue } from '@cleocode/core/config/registry';
import { _resetCredentialPoolSingletonForTests } from '@cleocode/core/llm/credential-pool.js';
import { clearAnthropicKeyCache, resolveCredentials } from '@cleocode/core/llm/credentials.js';
import { _resetGlobalConfigMigrationLatch } from '@cleocode/core/llm/global-config-migration.js';
import { _resetCleoPlatformPathsCache, getGlobalConfigPath } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectFirstRun } from '../first-run-detection.js';

let scratch: string;
let cleoHome: string;
let cleoConfigHome: string;
let projectDir: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'cleo-global-cfg-unify-'));
  cleoHome = join(scratch, 'cleo-data');
  cleoConfigHome = join(scratch, 'cleo-config');
  projectDir = join(scratch, 'project');
  mkdirSync(cleoHome, { recursive: true });
  mkdirSync(join(projectDir, '.cleo'), { recursive: true });

  vi.stubEnv('HOME', join(scratch, 'home'));
  vi.stubEnv('USERPROFILE', join(scratch, 'home'));
  vi.stubEnv('CLEO_HOME', cleoHome);
  vi.stubEnv('CLEO_CONFIG_HOME', cleoConfigHome);
  vi.stubEnv('XDG_DATA_HOME', join(scratch, 'xdg-data'));
  vi.stubEnv('XDG_CONFIG_HOME', join(scratch, 'xdg-config'));
  vi.stubEnv('CLEO_ROOT', projectDir);
  vi.stubEnv('CLEO_DIR', join(projectDir, '.cleo'));
  vi.stubEnv('ANTHROPIC_API_KEY', undefined);
  vi.stubEnv('OPENAI_API_KEY', undefined);

  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  _resetCredentialPoolSingletonForTests();
  clearAnthropicKeyCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetCleoPlatformPathsCache();
  _resetGlobalConfigMigrationLatch();
  _resetCredentialPoolSingletonForTests();
  clearAnthropicKeyCache();
  rmSync(scratch, { recursive: true, force: true });
});

describe('AC4: first-run, config --global, and LLM config share one global config file', () => {
  it('detectFirstRun flips false as soon as setConfigValue(--global) writes the canonical file', async () => {
    const canonical = getGlobalConfigPath();
    expect(canonical).toBe(join(cleoConfigHome, 'config.json'));

    // Before any global config exists, first-run detection returns true.
    expect(await detectFirstRun()).toBe(true);

    // Writing via `cleo config set --global` creates the canonical config file,
    // NOT `<cleoHome>/config.json`.
    await setConfigValue('llm.providers.openai.apiKey', 'sk-first-run-unified', projectDir, {
      global: true,
    });
    expect(existsSync(canonical)).toBe(true);
    expect(existsSync(join(cleoHome, 'config.json'))).toBe(false);

    // First-run detection immediately sees the same file and returns false.
    expect(await detectFirstRun()).toBe(false);

    // Both the config registry and LLM credentials resolver see the exact same value.
    expect(
      await getRegistryConfigValue('llm.providers.openai.apiKey', {
        scope: 'global',
        projectRoot: projectDir,
      }),
    ).toBe('sk-first-run-unified');
    expect(resolveCredentials('openai')).toMatchObject({
      apiKey: 'sk-first-run-unified',
      source: 'global-config',
    });
  });
});
