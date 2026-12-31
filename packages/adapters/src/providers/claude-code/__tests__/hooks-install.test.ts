/**
 * Tests for the Claude Code install provider's project settings.
 *
 * Validates that:
 * - No pre-compact hook is installed (T16411).
 * - A malformed settings file is reported and never rewritten (T12385).
 * - The user-global `$CLAUDE_HOME` is never written (T13227).
 *
 * The tests use real filesystem writes under a scoped tmp directory that
 * impersonates `$HOME` via the `HOME` env var, so no user config is touched.
 *
 * @task T1013
 * @task T13227
 * @epic T1000
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeCodeHookProvider } from '../hooks.js';
import { ClaudeCodeInstallProvider } from '../install.js';

describe('ClaudeCodeInstallProvider — project settings', () => {
  let fakeHome: string;
  let realHome: string | undefined;
  let realUserProfile: string | undefined;
  let realClaudeHome: string | undefined;
  let projectDir: string;

  beforeEach(() => {
    realHome = process.env.HOME;
    realUserProfile = process.env.USERPROFILE;
    realClaudeHome = process.env.CLAUDE_HOME;
    fakeHome = mkdtempSync(join(tmpdir(), 'cleo-claude-install-'));
    projectDir = mkdtempSync(join(tmpdir(), 'cleo-claude-project-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.CLAUDE_HOME = join(fakeHome, '.claude');
    mkdirSync(join(fakeHome, '.cleo', 'templates'), { recursive: true });
    writeFileSync(
      join(fakeHome, '.cleo', 'templates', 'CLEO-INJECTION.md'),
      'Fixture protocol: inspect authority and coverage.',
    );
  });

  afterEach(() => {
    if (realHome !== undefined) {
      process.env.HOME = realHome;
    } else {
      delete process.env.HOME;
    }
    if (realUserProfile !== undefined) {
      process.env.USERPROFILE = realUserProfile;
    } else {
      delete process.env.USERPROFILE;
    }
    if (realClaudeHome !== undefined) {
      process.env.CLAUDE_HOME = realClaudeHome;
    } else {
      delete process.env.CLAUDE_HOME;
    }
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('T16411: installs no pre-compact hook', async () => {
    const result = await new ClaudeCodeInstallProvider().install({ projectDir });
    expect(result.success).toBe(true);

    expect(existsSync(join(fakeHome, '.claude'))).toBe(false);
    expect(existsSync(join(projectDir, '.claude', 'hooks'))).toBe(false);
    const settings = readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf-8');
    expect(settings).toContain('cleo@cleocode');
    expect(settings).not.toContain('PreCompact');
  });

  // T12385 — a malformed settings.json used to be replaced with an object
  // holding only CLEO's entries (the parse error was caught and the writer
  // "started fresh"). It must now be reported and left byte-identical.
  describe('T12385 — malformed settings file is never rewritten', () => {
    const malformed = '{\n  "permissions": { "allow": ["Bash(ls)"] },\n  "model": "opus",\n';

    it('install reports the parse error and leaves the file byte-identical', async () => {
      const settingsPath = join(projectDir, '.claude', 'settings.local.json');
      mkdirSync(join(projectDir, '.claude'), { recursive: true });
      writeFileSync(settingsPath, malformed, 'utf-8');

      const result = await new ClaudeCodeInstallProvider().install({ projectDir });

      expect(readFileSync(settingsPath, 'utf-8')).toBe(malformed);
      expect(result.success).toBe(false);
      const errors = (result.details?.settingsErrors ?? []) as string[];
      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]).toMatch(/not a valid JSON object/);
      expect(existsSync(`${settingsPath}.lock`)).toBe(false);
    });

    it('hook registration reports the parse error and leaves the file byte-identical', async () => {
      const settingsPath = join(projectDir, '.claude', 'settings.local.json');
      mkdirSync(join(projectDir, '.claude'), { recursive: true });
      writeFileSync(settingsPath, malformed, 'utf-8');
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      const hooks = new ClaudeCodeHookProvider();
      await hooks.registerNativeHooks(projectDir);
      await hooks.unregisterNativeHooks();

      stderr.mockRestore();
      expect(readFileSync(settingsPath, 'utf-8')).toBe(malformed);
      expect(hooks.getSettingsError()).toMatch(/not a valid JSON object/);
    });

    it('preserves unrelated user settings when it does write', async () => {
      const settingsPath = join(projectDir, '.claude', 'settings.local.json');
      mkdirSync(join(projectDir, '.claude'), { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify({ model: 'opus', hooks: { Stop: [{ matcher: 'x', hooks: [] }] } }),
        'utf-8',
      );

      await new ClaudeCodeHookProvider().registerNativeHooks(projectDir);
      await new ClaudeCodeInstallProvider().install({ projectDir });

      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as {
        model?: string;
        enabledPlugins?: Record<string, boolean>;
        hooks?: Record<string, unknown[]>;
      };
      expect(settings.model).toBe('opus');
      expect(settings.enabledPlugins?.['cleo@cleocode']).toBe(true);
      expect(settings.hooks?.Stop).toHaveLength(2);
    });
  });
});
