/** T15900: route the post-write report through the real backup command. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PortableImportResult } from '@cleocode/contracts';
import { PortableBundleError } from '@cleocode/core/store/portable-bundle.js';
import { importPortableBundle } from '@cleocode/core/store/portable-bundle-import.js';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveFieldContext, setFieldContext } from '../../field-context.js';
import { setProjectionOptOut } from '../../projection-context.js';
import { backupCommand } from '../backup.js';

vi.mock('@cleocode/core/store/portable-bundle-import.js', () => ({
  detectBundleFormat: async () => 'v2',
  parsePathMappings: () => [],
  registerRelocatedProject: vi.fn(),
  importPortableBundle: vi.fn(),
}));

const report: PortableImportResult = {
  bundlePath: 'demo',
  scope: 'project',
  lossless: true,
  secretsIncluded: false,
  sections: [],
  requiresReentry: [{ section: 'project', relPath: 'test', remedy: 'private detail'.repeat(900) }],
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleo-cli-import-'));
  vi.stubEnv('CLEO_HOME', home);
  setFieldContext(resolveFieldContext({}));
  setProjectionOptOut(false);
  vi.mocked(importPortableBundle).mockResolvedValue(report);
});
afterEach(() => {
  setProjectionOptOut(false);
  setFieldContext(resolveFieldContext({}));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function run() {
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  await runCommand(backupCommand, { rawArgs: ['import', 'demo'] });
  expect(importPortableBundle).toHaveBeenCalledTimes(1);
  return [...out.mock.calls, ...err.mock.calls]
    .map(([text]) => String(text))
    .join('')
    .trim();
}

it('returns a private receipt for a large import', async () => {
  const text = await run();
  const { data } = JSON.parse(text);
  expect(text).not.toContain('private detail');
  expect(JSON.parse(readFileSync(data.receipt.path, 'utf8'))).toEqual(report);
});

it('keeps the mismatch failure and its details accessible', async () => {
  const data = { ...report, lossless: false };
  const error = new PortableBundleError('E_RESTORE_MISMATCH', 'mismatch', data);
  vi.mocked(importPortableBundle).mockRejectedValueOnce(error);
  const text = await run();
  const response = JSON.parse(text);
  expect(response.success).toBe(false);
  expect(response.error.codeName).toBe(error.code);
  expect(process.exitCode).toBe(error.exitCode);
  expect(JSON.parse(readFileSync(response.error.details.receipt.path, 'utf8'))).toEqual(data);
});

it('honors the full projection', async () => {
  setProjectionOptOut(true);
  expect(JSON.parse(await run()).data).toEqual(report);
});

it('resolves an explicit pointer against the original result', async () => {
  setFieldContext(resolveFieldContext({ field: '/data/requiresReentry/0/relPath' }));
  expect(await run()).toBe('test');
});
