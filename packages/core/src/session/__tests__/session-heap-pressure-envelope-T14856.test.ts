/**
 * Unbounded reads must report heap pressure and the archive fix. Bounded
 * discovery and single-session reads must still work under the same pressure.
 *
 * @task T14856
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const heap = vi.hoisted(() => ({
  reading: null as null | { used_heap_size: number; heap_size_limit: number },
}));

vi.mock('node:v8', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:v8')>();
  return {
    ...actual,
    getHeapStatistics: () =>
      heap.reading
        ? { ...actual.getHeapStatistics(), ...heap.reading }
        : actual.getHeapStatistics(),
  };
});

import { getTaskAccessor } from '../../store/data-accessor.js';
import { inheritedHeapMb, withHeapCeiling } from '../../tasks/heavy-tool-env.js';
import {
  sessionArchive,
  sessionFind,
  sessionGc,
  sessionList,
  sessionShow,
  sessionStats,
  sessionSwitch,
} from '../engine-ops.js';

const MB = 1024 * 1024;
const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '../../../../cleo/bin/cleo.js');
let tempDir: string;

function endedSession(index: number, padding: number): Session {
  const at = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    id: 'ses_t14856_cli_' + String(index).padStart(4, '0'),
    name: 'seed-' + index,
    status: 'ended',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    endedAt: at,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    debriefJson: JSON.stringify({ padding: 'x'.repeat(padding) }),
  } as unknown as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  heap.reading = null;
  tempDir = mkdtempSync(join(tmpdir(), 'cleo-t14856-engine-'));
  mkdirSync(join(tempDir, '.cleo', 'backups', 'operational'), { recursive: true });
  spawnSync('git', ['init', '-q', '.'], { cwd: tempDir });
  writeFileSync(
    join(tempDir, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const accessor = await getTaskAccessor(tempDir);
  for (let i = 0; i < 20; i++) await accessor.upsertSingleSession(endedSession(i, 256 * 1024));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

type Failed = { success: false; error: { code: string; message: string; fix?: string } };

describe('session commands keep E_HEAP_PRESSURE (T14856)', () => {
  const pressure = () => {
    heap.reading = { used_heap_size: 4 * MB, heap_size_limit: 8 * MB };
  };

  it('session list stays bounded under the same pressure (T14860) and succeeds', async () => {
    pressure();
    const r = (await sessionList(tempDir)) as unknown as { success: boolean };
    expect(r.success).toBe(true);
  });

  it('session find reads metadata under pressure and keeps newest-first order (T14686)', async () => {
    pressure();
    const r = await sessionFind(tempDir);
    if (!r.success) throw new Error(r.error.message);
    expect(r.data).toHaveLength(20);
    expect(r.data[0]?.id).toBe('ses_t14856_cli_0019');
    expect(r.data[0]).not.toHaveProperty('debriefJson');
  });

  it('session show can still read the selected debrief under pressure (T14686)', async () => {
    pressure();
    const requested = endedSession(3, 256 * 1024);
    const r = await sessionShow(tempDir, requested.id);
    if (!r.success) throw new Error(r.error.message);
    expect(r.data.id).toBe(requested.id);
    expect(r.data.debriefJson).toBe(requested.debriefJson);
  });

  it.each([
    ['session gc', (root: string) => sessionGc(root, { dryRun: true })],
    ['session gc (apply)', (root: string) => sessionGc(root, {})],
    ['session archive', (root: string) => sessionArchive(root)],
    ['session stats', (root: string) => sessionStats(root)],
    ['session switch', (root: string) => sessionSwitch(root, 'ses_t14856_cli_0003')],
  ])('%s returns E_HEAP_PRESSURE with the archive fix', async (_name, call) => {
    pressure();
    const r = (await call(tempDir)) as unknown as Failed;
    expect(r.success).toBe(false);
    expect(r.error.code).toBe('E_HEAP_PRESSURE');
    expect(r.error.fix).toContain('cleo session archive');
  });

  it('still serves session list when the heap has room', async () => {
    const ok = (await sessionList(tempDir)) as unknown as { success: boolean };
    expect(ok.success).toBe(true);
  });

  it.skipIf(!existsSync(BIN))(
    'CLI: find and show succeed while an unbounded gc dry run reports heap pressure (T14686)',
    async () => {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      // ~600 MB of debrief payloads, read under a small explicit heap cap.
      const accessor = await getTaskAccessor(tempDir);
      for (let i = 20; i < 60; i++) await accessor.upsertSingleSession(endedSession(i, 15 * MB));
      await closeAllDatabases();
      const clean: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CLEO_')) clean[k] = v;
      // The CLI honors the runner's NODE_OPTIONS before CLEO_MAX_OLD_SPACE_MB.
      // Tighten only the fixture children and preserve any already smaller cap.
      const inherited = inheritedHeapMb(clean.NODE_OPTIONS, totalmem() / MB);
      clean.NODE_OPTIONS = withHeapCeiling(clean.NODE_OPTIONS, Math.min(700, inherited ?? 700));
      const home = join(tempDir, 'home');
      mkdirSync(home, { recursive: true });
      for (const args of [
        ['session', 'gc', '--dry-run'],
        ['session', 'find'],
        ['session', 'show', 'ses_t14856_cli_0003'],
      ]) {
        const run = spawnSync(process.execPath, [BIN, ...args], {
          cwd: tempDir,
          env: { ...clean, CLEO_HOME: home, XDG_DATA_HOME: home },
          encoding: 'utf8',
          timeout: 120_000,
        });
        const out = (run.stdout ?? '') + (run.stderr ?? '');
        expect(run.signal, out).toBeNull();
        if (args[1] === 'gc') {
          expect(run.status, out).not.toBe(0);
          expect(out).toContain('E_HEAP_PRESSURE');
          expect(out).toContain('cleo session archive');
          expect(out).not.toContain('E_NOT_INITIALIZED');
          continue;
        }
        expect(run.status, out).toBe(0);
        const result = JSON.parse(run.stdout);
        expect(result.success).toBe(true);
        if (args[1] === 'find') {
          expect(result.data.sessions[0].id).toBe('ses_t14856_cli_0059');
          expect(result.data.sessions[0]).not.toHaveProperty('debriefJson');
        } else {
          expect(result.data.id).toBe(args[2]);
          expect(result.data.debriefJson).toBe(endedSession(3, 256 * 1024).debriefJson);
        }
      }
    },
    180_000,
  );
});
