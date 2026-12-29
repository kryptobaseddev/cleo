/**
 * A command exits with what it printed (T16481): `memory find` on a damaged
 * store printed code 3 and exited 1, and a health report whose overall result
 * is `error` exited 0. The renderer is the real one; only core is replaced.
 *
 * @task T16481
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryFind } from '@cleocode/core/memory/engine-compat';
import { getSystemHealth } from '@cleocode/core/system/health';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cleocode/core/memory/engine-compat', async (original) => ({
  ...(await original<typeof import('@cleocode/core/memory/engine-compat')>()),
  memoryFind: vi.fn(),
}));
vi.mock('@cleocode/core/system/health', async (original) => ({
  ...(await original<typeof import('@cleocode/core/system/health')>()),
  getSystemHealth: vi.fn(),
}));
vi.mock('@cleocode/core/store/open-cleo-db.js', async (original) => ({
  ...(await original<typeof import('@cleocode/core/store/open-cleo-db.js')>()),
  assertDoctorStoreIntegrity: vi.fn(),
}));

import { dispatchFromCli, dispatchRaw, reportRawError, resetCliDispatcher } from '../cli.js';

describe('the exit code matches the report (T16481)', () => {
  let project: string;
  let printed: string[];
  const exit = vi.fn();
  const previousExitCode = process.exitCode;
  const envelope = () => JSON.parse(printed.join(''));

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'cleo-exit-report-'));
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
    { message: 'database disk image is malformed', code: 3, codeName: 'E_DB_CORRUPT' },
    { message: 'some other failure', code: 1, codeName: 'E_BRAIN_SEARCH' },
  ])('memory find exits $code for "$message"', async ({ message, code, codeName }) => {
    vi.mocked(memoryFind).mockResolvedValue({
      success: false,
      error: { code: 'E_BRAIN_SEARCH', message },
    });

    await dispatchFromCli('query', 'memory', 'find', { query: 'anything' });
    expect(envelope().error).toMatchObject({ code, codeName });
    expect(exit).toHaveBeenCalledWith(code);

    printed = [];
    process.exitCode = undefined;
    const response = await dispatchRaw('query', 'memory', 'find', { query: 'anything' });
    expect(reportRawError(response, { operation: 'memory.find' })).toBe(code);
    expect(envelope().error).toMatchObject({ code });
    expect(process.exitCode).toBe(code);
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
