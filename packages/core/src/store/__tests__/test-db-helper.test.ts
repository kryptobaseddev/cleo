/**
 * The shared store fixture never depends on how fast the runner is (T15612).
 *
 * @task T15612
 */

import { afterEach, expect, it, vi } from 'vitest';
import * as identity from '../../nexus/identity.js';
import { createTestDb } from './test-db-helper.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it('createTestDb survives a stalled project registration (T15612)', async () => {
  const fingerprint = identity.projectPathFingerprint;
  const realNow = Date.now;
  // A loaded runner: a minute of wall time passes while git is probed.
  const stalled = vi
    .spyOn(identity, 'projectPathFingerprint')
    .mockImplementationOnce(async (...args) => {
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      return fingerprint(...args);
    });

  const env = await createTestDb();
  try {
    expect(stalled).toHaveBeenCalledOnce();
    expect(await env.accessor.loadSingleTask('T1')).toBeNull();
  } finally {
    await env.cleanup();
  }
});
