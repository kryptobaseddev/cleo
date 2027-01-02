/**
 * Tests for session management.
 * @task T4463
 * @epic T4454
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  endSession,
  gcSessions,
  listSessions,
  parseScope,
  resumeSession,
  sessionStatus,
  startSession,
} from '../index.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../session-id.js';
import { TERMINAL_KEY_SOURCES } from '../terminal-identity.js';

// T12864: these tests pin the SDK scope guard for an UNIDENTIFIED caller (no
// terminal key at all), so they never depend on the process tree they run in;
// a test that ends a session names it explicitly.
vi.mock('../terminal-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../terminal-identity.js')>();
  return { ...actual, resolveTerminalKeys: () => [] };
});

describe('parseScope', () => {
  it('parses global scope', () => {
    expect(parseScope('global')).toEqual({ type: 'global' });
  });

  it('parses epic scope', () => {
    expect(parseScope('epic:T001')).toEqual({ type: 'epic', epicId: 'T001', rootTaskId: 'T001' });
  });

  it('rejects invalid scope', () => {
    expect(() => parseScope('invalid')).toThrow('Invalid scope format');
  });
});

describe('Session lifecycle', () => {
  let tempDir: string;
  let cleoDir: string;

  beforeEach(async () => {
    // Each test owns a fresh store at the explicitly supplied project root.
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    // T12530: this process has NO stable terminal identity (see the mock
    // above), so the SDK applies the scope-based single-session guard. Clear the
    // host terminal's keys so the result does not depend on where the suite runs.
    for (const s of TERMINAL_KEY_SOURCES) {
      vi.stubEnv(s.envVar, undefined);
      if (s.qualifierEnvVar) vi.stubEnv(s.qualifierEnvVar, undefined);
    }
    for (const name of SESSION_ENV_KEY_PRECEDENCE) vi.stubEnv(name, undefined);
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-test-'));
    cleoDir = join(tempDir, '.cleo');
    await mkdir(cleoDir, { recursive: true });
    await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // Close ALL SQLite connections before cleanup — Windows locks open files
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* module may not be loaded */
    }
    // Race rm against an 8s timeout. On Windows, fs.rm can block indefinitely
    // on locked SQLite WAL files — racing prevents the hook from timing out.
    await Promise.race([
      rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
    ]);
  });

  it('starts a new session', async () => {
    const session = await startSession(tempDir, {
      name: 'Test session',
      scope: 'epic:T001',
    });

    expect(session.id).toMatch(/^session-/);
    expect(session.name).toBe('Test session');
    expect(session.status).toBe('active');
    expect(session.scope).toEqual({ type: 'epic', epicId: 'T001', rootTaskId: 'T001' });
  });

  it.each([
    false,
    true,
  ])('keeps bundled adapters inactive and provider settings unchanged (existing: %s)', async (existingSettings) => {
    const { AdapterManager } = await import('../../adapters/manager.js');
    const { discoverAdapterManifests } = await import('../../adapters/discovery.js');
    const providerDetection = await import('../../metrics/provider-detection.js');
    expect(
      discoverAdapterManifests(tempDir).some((manifest) => manifest.id === 'claude-code'),
    ).toBe(true);
    const detection = vi
      .spyOn(providerDetection, 'detectRuntimeProviderContext')
      .mockReturnValue({ runtimeProviderId: 'claude-code' });
    AdapterManager.resetInstance();
    const manager = AdapterManager.getInstance(tempDir);
    const activate = vi.spyOn(manager, 'activate');
    await mkdir(join(tempDir, '.git'), { recursive: true });
    vi.stubEnv('CLEO_ROOT', tempDir);
    const settingsFile = join(tempDir, '.claude', 'settings.local.json');
    const settings = '{"permissions":{"allow":["Bash(git status)"]}}\n';
    if (existingSettings) {
      await mkdir(join(tempDir, '.claude'));
      await writeFile(settingsFile, settings);
    }
    try {
      await startSession(tempDir, { name: 'Project-only activation', scope: 'global' });
      await vi.waitFor(() => expect(activate).toHaveBeenCalledWith('claude-code'));
      await expect(activate.mock.results[0]?.value).rejects.toThrow(
        'Adapter manifest not found: claude-code',
      );
      expect(manager.getManifest('claude-code')).toBeNull();
      expect(manager.getActive()).toBeNull();
      expect(existsSync(settingsFile)).toBe(existingSettings);
      if (existingSettings) expect(await readFile(settingsFile, 'utf8')).toBe(settings);
    } finally {
      detection.mockRestore();
      activate.mockRestore();
      await manager.dispose();
      AdapterManager.resetInstance();
    }
  });

  it('shows session status', async () => {
    // No session yet
    const noSession = await sessionStatus(tempDir, {});
    expect(noSession).toBeNull();

    // Start one
    const started = await startSession(tempDir, { name: 'Test', scope: 'global' });

    // This caller has no identity of its own, so it names its session (T15876).
    vi.stubEnv('CLEO_SESSION_ID', started.id);
    const active = await sessionStatus(tempDir, {});
    expect(active).not.toBeNull();
    expect(active!.status).toBe('active');
  });

  it('ends a session', async () => {
    const started = await startSession(tempDir, {
      name: 'Ending session',
      scope: 'global',
    });

    const ended = await endSession(tempDir, { note: 'Done for now', sessionId: started.id });
    expect(ended.id).toBe(started.id);
    expect(ended.status).toBe('ended');
    expect(ended.endedAt).toBeDefined();
    expect(ended.notes).toContain('Done for now');
  });

  it('throws when ending non-existent session', async () => {
    await expect(endSession(tempDir, {})).rejects.toThrow('No active session');
  });

  it('prevents duplicate scope sessions', async () => {
    await startSession(tempDir, { name: 'First', scope: 'epic:T001' });

    await expect(startSession(tempDir, { name: 'Second', scope: 'epic:T001' })).rejects.toThrow(
      'Active session already exists',
    );
  });

  it('allows different scope sessions', async () => {
    await startSession(tempDir, { name: 'Epic 1', scope: 'epic:T001' });
    const s2 = await startSession(tempDir, { name: 'Epic 2', scope: 'epic:T002' });
    expect(s2.status).toBe('active');
  });

  it('resumes an ended session', async () => {
    const started = await startSession(tempDir, { name: 'Resumable', scope: 'global' });
    await endSession(tempDir, { sessionId: started.id });

    const resumed = await resumeSession(tempDir, { sessionId: started.id });
    expect(resumed.status).toBe('active');
  });

  it('lists sessions', async () => {
    const s1 = await startSession(tempDir, { name: 'Session 1', scope: 'global' });
    await endSession(tempDir, { sessionId: s1.id });
    await startSession(tempDir, { name: 'Session 2', scope: 'epic:T001' });

    const all = await listSessions(tempDir, {});
    expect(all).toHaveLength(2);

    const activeOnly = await listSessions(tempDir, { status: 'active' });
    expect(activeOnly).toHaveLength(1);
    expect(activeOnly[0]!.name).toBe('Session 2');
  });

  it('garbage collects old sessions', async () => {
    // Start and end a session (simulating an old one is harder, so we test the API)
    await startSession(tempDir, { name: 'Recent', scope: 'global' });

    const result = await gcSessions(tempDir, { maxAgeDays: 24 });
    expect(result.orphaned).toHaveLength(0); // Recent session not orphaned
  });
});
