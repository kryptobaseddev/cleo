/**
 * A health report whose overall result is `error` exits 2, where it exited 0
 * (T16481). The renderer is the real one; only core is replaced.
 *
 * @task T16481
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSystemHealth } from '@cleocode/core/system/health';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cleocode/core/system/health', async (original) => ({
  ...(await original<typeof import('@cleocode/core/system/health')>()),
  getSystemHealth: vi.fn(),
}));
vi.mock('@cleocode/core/store/open-cleo-db.js', async (original) => ({
  ...(await original<typeof import('@cleocode/core/store/open-cleo-db.js')>()),
  assertDoctorStoreIntegrity: vi.fn(),
}));

import { dispatchFromCli, resetCliDispatcher } from '../cli.js';

describe('the exit code of a health report (T16481)', () => {
  let project: string;
  let printed: string[];
  const exit = vi.fn();
  const previousExitCode = process.exitCode;
  const envelope = () => JSON.parse(printed.join(''));

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'cleo-health-exit-'));
    mkdirSync(join(project, '.cleo'));
    mkdirSync(join(project, '.git'));
    vi.stubEnv('CLEO_ROOT', project);
    resetCliDispatcher();
    printed = [];
    exit.mockReset();
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      exit(code);
      return undefined as never;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(project, { recursive: true, force: true });
  });

  it.each([
    { overall: 'error', exitCode: 2 },
    { overall: 'warning', exitCode: undefined },
    { overall: 'healthy', exitCode: undefined },
  ] as const)('a health report with overall $overall sets $exitCode', async (row) => {
    vi.mocked(getSystemHealth).mockResolvedValue({
      overall: row.overall,
      checks: [],
      version: 'test',
      installation: 'ok',
    });

    await dispatchFromCli('query', 'admin', 'health', {}, { command: 'doctor' });

    expect(envelope().data.overall).toBe(row.overall);
    expect(process.exitCode).toBe(row.exitCode);
    expect(exit).not.toHaveBeenCalled();
  });
});
