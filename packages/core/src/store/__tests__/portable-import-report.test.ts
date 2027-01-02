import { hash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PortableImportResult } from '@cleocode/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectPortableImport } from '../portable-import-report.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cleo-import-receipt-'));
  vi.stubEnv('CLEO_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function report(count: number): PortableImportResult {
  return {
    scope: 'project',
    bundlePath: '/private/bundle',
    lossless: true,
    secretsIncluded: false,
    requiresReentry: [{ relPath: 'key', remedy: 'restore locally', section: 'project' }],
    sections: [
      {
        kind: 'project',
        originalRoot: '/private/original',
        destinationRoot: '/private/new',
        filesWritten: count,
        databasesWritten: 1,
        tablesCompared: 15,
        hashesCompared: count,
        hashSkipped: ['cleo.db'],
        hashMismatches: [],
        mismatches: [],
        keyCounts: [],
        registry: { status: 'failed', detail: 'registry unavailable' },
        relocation: {
          fromRoot: '/private/original',
          toRoot: '/private/new',
          rewritten: [],
          leftOutsideRoot: [],
          rewrittenTargetMissing: [{ location: 'paths', count: 2 }],
          leftUnderOldRoot: Array.from({ length: count }, (_, i) => ({
            location: 'history/' + i,
            count: 3,
            example: 'private data Δ',
          })),
        },
      },
    ],
  };
}

it('leaves a small report untouched without writing a receipt', async () => {
  const input = report(1);
  expect(await projectPortableImport(input)).toBe(input);
  expect(existsSync(join(home, 'backups'))).toBe(false);
});

it('preserves every finding privately and bounds the default result across sections', async () => {
  const input = report(5000);
  input.sections.push({ ...input.sections[0]!, registry: { status: 'registered', detail: 'ok' } });
  const result = await projectPortableImport(input);
  if (!('receipt' in result)) throw new Error('full receipt missing');
  expect(result).toMatchObject({
    scope: 'project',
    lossless: true,
    registrationFailed: true,
    registry: { failed: 1, registered: 1 },
    totals: {
      sections: 2,
      filesWritten: 10000,
      hashesCompared: 10000,
      hashSkipped: 2,
      leftUnderOldRoot: 30000,
      rewrittenTargetMissing: 4,
      requiresReentry: 1,
    },
  });
  const text = JSON.stringify(result);
  expect(Buffer.byteLength(text)).toBeLessThan(2048);
  expect(text).not.toContain('private data');
  const raw = readFileSync(result.receipt.path);
  expect(raw.toString()).toBe(JSON.stringify(input));
  expect(result.receipt.bytes).toBe(raw.length);
  expect(result.receipt.sha256).toBe(hash('sha256', raw));
  if (process.platform !== 'win32') expect(statSync(result.receipt.path).mode & 0o777).toBe(0o600);
});

it('keeps the complete evidence and warns when the backup directory is a link', async () => {
  symlinkSync(home, join(home, 'backups'), 'junction');
  const input = report(200);
  const result = await projectPortableImport(input);
  expect(result).toMatchObject({
    receiptError: expect.stringContaining('Do not repeat'),
    sections: input.sections,
  });
  expect(result).not.toHaveProperty('receipt');
});
