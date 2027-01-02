/**
 * Tests for the Cursor install provider's files.
 *
 * Validates that:
 * - No pre-compact hook is installed and `.cursor/hooks.json` is left alone (T16411).
 * - Rule files go through the CAAMP writer (T12385).
 *
 * The test writes to a scoped tmp project directory so no user config is
 * touched.
 *
 * @task T1013
 * @epic T1000
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CursorInstallProvider } from '../install.js';

describe('CursorInstallProvider — installed files', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'cleo-cursor-install-'));
    const fixtureHome = join(projectDir, 'fixture-home');
    vi.stubEnv('HOME', fixtureHome);
    vi.stubEnv('USERPROFILE', fixtureHome);
    vi.stubEnv('CLEO_HOME', join(fixtureHome, '.cleo'));
    mkdirSync(join(fixtureHome, '.cleo', 'templates'), { recursive: true });
    writeFileSync(
      join(fixtureHome, '.cleo', 'templates', 'CLEO-INJECTION.md'),
      'Fixture protocol: inspect authority and coverage.',
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('T16411: installs no pre-compact hook and leaves hooks.json alone', async () => {
    const hooksJsonPath = join(projectDir, '.cursor', 'hooks.json');
    mkdirSync(join(projectDir, '.cursor'), { recursive: true });
    const own = '{ "hooks": { "stop": [ ';
    writeFileSync(hooksJsonPath, own, 'utf-8');

    const result = await new CursorInstallProvider().install({ projectDir });

    expect(result.success).toBe(true);
    expect(readFileSync(hooksJsonPath, 'utf-8')).toBe(own);
    expect(existsSync(join(projectDir, '.cursor', 'hooks'))).toBe(false);
  });

  it('T12385: writes rule files through the CAAMP writer (managed block, registry references)', async () => {
    const legacyPath = join(projectDir, '.cursorrules');
    // A pre-CAAMP .cursorrules with the old bare reference lines appended.
    writeFileSync(
      legacyPath,
      '# Project Rules\nUse TypeScript.\n@~/.cleo/templates/CLEO-INJECTION.md\n@.cleo/memory-bridge.md\n',
      'utf-8',
    );

    await new CursorInstallProvider().install({ projectDir });

    const legacy = readFileSync(legacyPath, 'utf-8');
    expect(legacy).toContain('# Project Rules\nUse TypeScript.');
    expect(legacy).toContain('<!-- CAAMP:START -->');
    expect(legacy.match(/CLEO-INJECTION\.md/g)).toHaveLength(1);

    const mdc = readFileSync(join(projectDir, '.cursor', 'rules', 'cleo.mdc'), 'utf-8');
    expect(mdc.startsWith('---\n')).toBe(true);
    expect(mdc).toContain('alwaysApply: true');
    expect(mdc).toContain('<!-- CAAMP:START -->');
    expect(mdc).toContain('@.cleo/memory-bridge.md');
  });
});
