/**
 * T14856 AC3 (review follow-up): the heap-pressure refusal must reach the
 * command output. sessionList / sessionFind relabelled every non-migration
 * error as E_NOT_INITIALIZED, and sessionShow kept the message but replaced
 * the code, so agents never saw E_HEAP_PRESSURE or the archive fix.
 *
 * @task T14856
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

  it('session find returns E_HEAP_PRESSURE with the archive fix', async () => {
    pressure();
    const r = (await sessionFind(tempDir)) as unknown as Failed;
    expect(r.success).toBe(false);
    expect(r.error.code).toBe('E_HEAP_PRESSURE');
    expect(r.error.fix).toContain('cleo session archive');
  });

  it('session show returns E_HEAP_PRESSURE, not E_NOT_INITIALIZED', async () => {
    pressure();
    const r = (await sessionShow(tempDir, 'ses_t14856_cli_0003')) as unknown as Failed;
    expect(r.success).toBe(false);
    expect(r.error.code).toBe('E_HEAP_PRESSURE');
    expect(r.error.fix).toContain('cleo session archive');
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
    'CLI: cleo session find and session show print E_HEAP_PRESSURE and the archive fix',
    async () => {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
      // ~600 MB of debrief payloads, read under a small explicit heap cap.
      const accessor = await getTaskAccessor(tempDir);
      for (let i = 20; i < 60; i++) await accessor.upsertSingleSession(endedSession(i, 15 * MB));
      await closeAllDatabases();
      const clean: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CLEO_')) clean[k] = v;
      const home = join(tempDir, 'home');
      mkdirSync(home, { recursive: true });
      for (const args of [
        ['session', 'find'],
        ['session', 'show', 'ses_t14856_cli_0003'],
      ]) {
        const run = spawnSync(process.execPath, [BIN, ...args], {
          cwd: tempDir,
          env: { ...clean, CLEO_HOME: home, XDG_DATA_HOME: home, CLEO_MAX_OLD_SPACE_MB: '700' },
          encoding: 'utf8',
          timeout: 120_000,
        });
        const out = (run.stdout ?? '') + (run.stderr ?? '');
        expect(run.signal, out).toBeNull();
        expect(out).toContain('E_HEAP_PRESSURE');
        expect(out).toContain('cleo session archive');
        expect(out).not.toContain('E_NOT_INITIALIZED');
      }
    },
    180_000,
  );
});
