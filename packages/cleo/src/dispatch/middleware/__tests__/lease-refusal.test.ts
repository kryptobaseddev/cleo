/**
 * T15932: a query whose data a lease holder withheld fails with the typed error,
 * while a mutation and a health check keep their result.
 */

import { DatabaseSync } from 'node:sqlite';
import {
  _resetWriterLeaseStateForTest,
  withColdOpenLease,
} from '@cleocode/core/store/writer-lease';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createLeaseRefusal } from '../lease-refusal.js';

let db: DatabaseSync;

const request = (gateway: 'query' | 'mutate', domain: string, operation: string) =>
  ({ gateway, domain, operation, source: 'cli', requestId: 'r1' }) as DispatchRequest;

/** A handler that goes on without the section another process kept it from reading. */
const handler = (req: DispatchRequest) => async (): Promise<DispatchResponse> => {
  await withColdOpenLease('project', db, async () => undefined, { ttlMs: 20 }).catch(
    () => undefined,
  );
  const { gateway, domain, operation, source, requestId } = req;
  const meta = { gateway, domain, operation, source, requestId, timestamp: '', duration_ms: 0 };
  return { success: true, meta, data: { partial: true } };
};

const run = (req: DispatchRequest): Promise<DispatchResponse> =>
  createLeaseRefusal()(req, handler(req));

describe('lease refusal middleware', () => {
  beforeEach(async () => {
    vi.stubEnv('CLEO_WRITER_LEASE_MODE', 'require');
    db = new DatabaseSync(':memory:');
    await withColdOpenLease('project', db, async () => undefined);
    // This process is the live holder, under an id that proves nothing about it.
    db.prepare(
      `INSERT INTO _writer_leases (scope, lane, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms, reentrancy_depth, active)
       VALUES ('project', 'tasks', 'other', ?, 99, ?, ?, 60000, 1, 1)`,
    ).run(process.pid, Date.now(), Date.now());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetWriterLeaseStateForTest();
    db.close();
  });

  it.each([
    ['session', 'board'],
    ['session', 'briefing.show'],
    ['tasks', 'current'],
    ['tasks', 'next'],
    ['tasks', 'show'],
    ['tasks', 'claim.show'],
  ])('fails the query %s.%s', async (domain, operation) => {
    const response = await run(request('query', domain, operation));
    expect(response).toMatchObject({
      success: false,
      error: { code: 'E_LEASE_UNAVAILABLE', exitCode: 7, fix: expect.stringContaining('retry') },
    });
    expect(response.data).toBeUndefined();
  });

  it.each([
    ['mutate', 'tasks', 'add'],
    ['query', 'admin', 'health'],
  ] as const)('keeps the result of %s %s.%s', async (gateway, domain, operation) => {
    const response = await run(request(gateway, domain, operation));
    expect(response).toMatchObject({ success: true, data: { partial: true } });
  });
});
