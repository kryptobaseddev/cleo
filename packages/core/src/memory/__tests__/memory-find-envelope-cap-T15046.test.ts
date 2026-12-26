/**
 * `memory find` on a large store stays bounded (T15046): the default result is
 * cut to its limit, `--compact` keeps only what picks a hit, and the default
 * envelope cap holds even for `--limit 0`.
 *
 * @task T15046
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SearchBrainCompactResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { capEnvelopeData, ENVELOPE_DATA_BYTE_CAP } from '../../dispatch/mvi-projection.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { memoryFind } from '../engine-compat.js';

let env: TestDbEnv;

/** Observations in the fixture store, every one matching the query. */
const SEEDED = 300;

/** UTF-8 bytes of a value's JSON. */
function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

beforeEach(async () => {
  env = await createTestDb();
  process.env['CLEO_DIR'] = env.cleoDir;
  await mkdir(join(env.tempDir, 'home'), { recursive: true });
  process.env['CLEO_HOME'] = join(env.tempDir, 'home');
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(env.tempDir);
  for (let n = 0; n < SEEDED; n++) {
    await accessor.addObservation({
      id: `O-big${n}`,
      type: 'discovery',
      title: `release finding ${n} ${'detail '.repeat(30)}`,
      narrative: `the release run ${n} ${'context '.repeat(200)}`,
      sourceType: 'manual',
    });
  }
});

afterEach(async () => {
  const { closeBrainDb } = await import('../../store/memory-sqlite.js');
  closeBrainDb();
  const { _resetDualScopeDbCache } = await import('../../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  delete process.env['CLEO_DIR'];
  delete process.env['CLEO_HOME'];
  await env.cleanup();
});

describe('memory find stays bounded on a large store (T15046)', () => {
  it('defaults to a bounded result that fits the envelope cap', async () => {
    const result = await memoryFind({ query: 'release', tables: ['observations'] }, env.tempDir);
    expect(result.success).toBe(true);
    const data = result.data as SearchBrainCompactResult;
    expect(data.results.length).toBeLessThanOrEqual(10);
    expect(data.truncated?.matched).toBeGreaterThan(10);
    const capped = capEnvelopeData(data, { fullView: 'cleo memory find release --full' });
    expect(capped.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
  });

  it('--compact keeps id, type, title, date and the fetch command only', async () => {
    const result = await memoryFind(
      { query: 'release', tables: ['observations'], limit: 5, compact: true },
      env.tempDir,
    );
    const data = result.data as SearchBrainCompactResult;
    expect(data.results).toHaveLength(5);
    for (const hit of data.results) {
      for (const key of Object.keys(hit)) {
        expect(['id', 'type', 'title', 'date', '_next']).toContain(key);
      }
    }
  });

  it('--limit 0 returns every match, and the default envelope cap still holds', async () => {
    const result = await memoryFind(
      { query: 'release', tables: ['observations'], limit: 0 },
      env.tempDir,
    );
    const data = result.data as SearchBrainCompactResult;
    expect(data.results.length).toBe(SEEDED);
    expect(bytes(data)).toBeGreaterThan(ENVELOPE_DATA_BYTE_CAP);
    const capped = capEnvelopeData(data, { fullView: 'cleo memory find release --full' });
    expect(capped.capped).toBe(true);
    expect(capped.bytes).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
    expect((capped.data as Record<string, unknown>)['_capped']).toMatchObject({
      fullView: 'cleo memory find release --full',
    });
  });
});
