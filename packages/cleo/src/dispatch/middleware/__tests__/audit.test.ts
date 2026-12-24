/**
 * Tests for the audit middleware (Pino + SQLite dual-write).
 *
 * createAudit() writes structured audit entries to:
 *   1. Pino logger (subsystem: 'audit')
 *   2. SQLite audit_log table
 *
 * @task T4844
 * @task T12031 — cross-process durable gradeMode tests
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';

// Hoist mock functions so vi.mock factories can reference them
const {
  mockLogInfo,
  mockLogWarn,
  mockLogError,
  mockInsertRun,
  mockInsertValues,
  mockInsert,
  mockResolveCurrentSession,
} = vi.hoisted(() => {
  const mockInsertRun = vi.fn().mockResolvedValue(undefined);
  const mockInsertValues = vi.fn(() => ({ run: mockInsertRun }));
  const mockInsert = vi.fn(() => ({ values: mockInsertValues }));
  const mockResolveCurrentSession = vi.fn().mockResolvedValue(null);
  return {
    mockLogInfo: vi.fn(),
    mockLogWarn: vi.fn(),
    mockLogError: vi.fn(),
    mockInsertRun,
    mockInsertValues,
    mockInsert,
    mockResolveCurrentSession,
  };
});

/**
 * Wait until the test's own fire-and-forget SQLite write has run. A fixed
 * sleep is not enough: the first write imports the audit schema modules on
 * demand, which can outlast any sleep on a cold transform cache, and a write
 * that outlives its test lands in the next test's mocks.
 */
async function settleWrite(): Promise<void> {
  await vi.waitFor(() => expect(mockInsertRun).toHaveBeenCalled());
}

// Mock Pino logger
vi.mock('../../../../../core/src/logger.js', () => ({
  getLogger: vi.fn(() => ({
    info: mockLogInfo,
    warn: mockLogWarn,
    error: mockLogError,
  })),
}));

// Mock the dispatch lib/config so auditLog is enabled
vi.mock('../../lib/config.js', () => ({
  getConfig: vi.fn(() => ({ auditLog: true })),
}));

// Mock data-accessor for session lookup (avoids DB reads)
vi.mock('../../../../../core/src/store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn().mockResolvedValue({
    loadSessions: vi.fn().mockResolvedValue({ sessions: [] }),
  }),
}));

// Mock SQLite writes.
// T5158: session-hooks.ts (auto-registered via handlers/index.ts) now imports
// sqlite-backup.ts, which consumes getNativeDb() at module load. The mock
// must declare it so Vitest doesn't throw on hoisted factory evaluation.
vi.mock('../../../../../core/src/store/sqlite.js', () => ({
  getDb: vi.fn().mockResolvedValue({
    insert: mockInsert,
  }),
  getNativeDb: vi.fn().mockReturnValue(null),
}));

// T5158: sqlite-backup.ts also imports getBrainNativeDb — mock it so the
// audit test does not have to spin up a real brain.db handle.
vi.mock('../../../../../core/src/store/memory-sqlite.js', () => ({
  getBrainNativeDb: vi.fn().mockReturnValue(null),
}));

// Mock session-store for T12031 cross-process gradeMode resolution
vi.mock('../../../../../core/src/store/session-store.js', () => ({
  createSession: vi.fn(),
  getActiveSession: vi.fn().mockResolvedValue(null),
  resolveCurrentSession: (...args: unknown[]) => mockResolveCurrentSession(...args),
  // T12500: grade-mode lookup resolves the caller's BOUND session.
  resolveBoundSession: async (...args: unknown[]) => {
    const session = await mockResolveCurrentSession(...args);
    return session ? { session, via: 'env' } : null;
  },
  resolveCurrentSessionId: vi.fn().mockResolvedValue(null),
}));

vi.mock('../../../../../core/src/store/tasks-schema.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    // Override only what the test needs to mock
  };
});

// Mock validation-schemas so Zod check passes without real validation
vi.mock('../../../../../core/src/store/audit-log-schema.js', () => ({
  AuditLogInsertSchema: {
    safeParse: vi.fn((data: unknown) => ({ success: true, data })),
  },
}));

import { createAudit } from '../audit.js';

describe('createAudit middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    // Drain fire-and-forget promises from previous test before clearing
    await new Promise((resolve) => setTimeout(resolve, 100));
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  function makeRequest(overrides?: Partial<DispatchRequest>): DispatchRequest {
    return {
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'add',
      params: { taskId: 'T100', title: 'Test task' },
      source: 'cli',
      requestId: 'req-001',
      ...overrides,
    };
  }

  function makeResponse(overrides?: Partial<DispatchResponse>): DispatchResponse {
    return {
      meta: {
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'add',
        timestamp: new Date().toISOString(),
        duration_ms: 10,
        source: 'cli',
        requestId: 'req-001',
      },
      success: true,
      data: { taskId: 'T100' },
      ...overrides,
    };
  }

  it('should pass through to next and return the response', async () => {
    const middleware = createAudit();
    const response = makeResponse();
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest();

    const result = await middleware(request, next);
    await settleWrite();

    expect(next).toHaveBeenCalledOnce();
    expect(result).toBe(response);
  });

  it('should log mutations via Pino', async () => {
    const middleware = createAudit();
    const response = makeResponse();
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest();

    await middleware(request, next);
    await settleWrite();

    expect(mockLogInfo).toHaveBeenCalledOnce();
    const [logObj, logMsg] = mockLogInfo.mock.calls[0]!;
    expect(logObj.domain).toBe('tasks');
    expect(logObj.operation).toBe('add');
    expect(logObj.success).toBe(true);
    expect(logMsg).toContain('tasks.add');
  });

  it('should write mutations to SQLite', async () => {
    const middleware = createAudit();
    const response = makeResponse();
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest();

    await middleware(request, next);

    await settleWrite();
    expect(mockInsert).toHaveBeenCalled();
    expect(mockInsertValues).toHaveBeenCalled();
    const insertedValues = (mockInsertValues.mock.calls as any)[0]![0];
    expect(insertedValues.domain).toBe('tasks');
    expect(insertedValues.operation).toBe('add');
    expect(insertedValues.success).toBe(1);
    expect(insertedValues.gateway).toBe('mutate');
  });

  it('should persist requestId, idempotencyKey, and replay payload for idempotent retries', async () => {
    const middleware = createAudit();
    const response = makeResponse({ data: { taskId: 'T100', applied: true } });
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest({ params: { taskId: 'T100', idempotencyKey: 'retry-1' } });

    await middleware(request, next);

    expect(mockInsertValues).toHaveBeenCalled();
    const insertedValues = (mockInsertValues.mock.calls as any)[0]![0];
    expect(insertedValues.requestId).toBe('req-001');
    // T13777: outside the twin's UNIQUE idempotency tuple, so a failed attempt and its retry both record.
    expect(insertedValues.dispatchIdempotencyKey).toBe('retry-1');
    expect(insertedValues.idempotencyKey).toBeUndefined();
    expect(JSON.parse(insertedValues.afterJson)).toEqual({
      success: true,
      data: { taskId: 'T100', applied: true },
    });
  });

  it('keeps an unkeyed mutation to the author identity a peer needs', async () => {
    const middleware = createAudit();
    const response = makeResponse({
      data: {
        agentId: 'agent-peer',
        claim: { sessionId: 'ses-peer', agentId: 'agent-peer' },
        notes: 'the rest of the response is not an authorship record',
      },
    });
    await middleware(makeRequest({ operation: 'claim', params: { taskId: 'T100' } }), () =>
      Promise.resolve(response),
    );
    await settleWrite();
    const inserted = mockInsertValues.mock.calls[0]?.[0] as Record<string, string | null>;
    expect(JSON.parse(inserted.afterJson ?? 'null')).toEqual({
      success: true,
      sessionId: 'ses-peer',
      agentId: 'agent-peer',
    });
    const { reviewAuthors } = await import('../../../../../core/src/tasks/review-verdict.js');
    expect(
      reviewAuthors(
        { claim: null },
        [{ beforeJson: null, afterJson: inserted.afterJson ?? null, sessionId: null }],
        [],
      ),
    ).toEqual({ sessionIds: ['ses-peer'], agentIds: ['agent-peer'] });
  });

  it('should NOT audit query operations (non-grade session)', async () => {
    const middleware = createAudit();
    const response = makeResponse({ meta: { ...makeResponse().meta, gateway: 'query' } });
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest({ gateway: 'query' });

    await middleware(request, next);

    // Wait for fire-and-forget promises
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(mockLogInfo).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it('should not block the pipeline if SQLite write fails', async () => {
    mockInsertRun.mockRejectedValueOnce(new Error('Disk full'));

    const middleware = createAudit();
    const response = makeResponse();
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest();

    const result = await middleware(request, next);
    await settleWrite();

    // Pipeline should still return the response
    expect(result).toBe(response);
    // Pino log should still have been written
    expect(mockLogInfo).toHaveBeenCalled();
  });

  it('should include error message for failed mutations', async () => {
    const middleware = createAudit();
    const response = makeResponse({
      success: false,
      error: { code: 'E_NOT_FOUND', message: 'Task not found', exitCode: 4 },
    });
    const next = vi.fn(() => Promise.resolve(response));
    const request = makeRequest();

    await middleware(request, next);

    await settleWrite();

    // Check Pino log includes failure info
    const [logObj] = mockLogInfo.mock.calls[0]!;
    expect(logObj.success).toBe(false);
    expect(logObj.exitCode).toBe(4);

    // Check SQLite insert includes error
    const insertedValues = (mockInsertValues.mock.calls as any)[0]![0];
    expect(insertedValues.errorMessage).toBe('Task not found');
    expect(insertedValues.success).toBe(0);
  });

  it('writes a failed mutation row before the response leaves the middleware (T13164)', async () => {
    // The CLI's error path calls process.exit right after the envelope. A
    // fire-and-forget insert lost that race on every run, so the row must be
    // written before the middleware resolves — no settle delay in this test.
    const insert = Promise.withResolvers<undefined>();
    mockInsertRun.mockReturnValueOnce(insert.promise);
    const middleware = createAudit();
    const response = makeResponse({
      success: false,
      error: { code: 'E_NOT_FOUND', message: 'Task not found', exitCode: 4 },
    });
    let resolved = false;
    const pending = middleware(makeRequest(), () => Promise.resolve(response)).then((r) => {
      resolved = true;
      return r;
    });

    await vi.waitFor(() => expect(mockInsertRun).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);

    insert.resolve(undefined);
    await expect(pending).resolves.toBe(response);
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({ success: 0, errorMessage: 'Task not found' }),
    );
  });

  // ── T12031: cross-process durable gradeMode ──

  describe('grade-mode query auditing (T12031)', () => {
    it('should audit queries when env CLEO_SESSION_GRADE is set', async () => {
      process.env.CLEO_SESSION_GRADE = 'true';
      const middleware = createAudit();
      const response = makeResponse({ meta: { ...makeResponse().meta, gateway: 'query' } });
      const next = vi.fn(() => Promise.resolve(response));
      const request = makeRequest({ gateway: 'query' });

      await middleware(request, next);

      await settleWrite();
      expect(mockLogInfo).toHaveBeenCalledOnce();
      expect(mockInsert).toHaveBeenCalled();
    });

    it('should audit queries from durable gradeMode when env is NOT set', async () => {
      // Simulate a fresh subprocess: no CLEO_SESSION_GRADE env, but
      // the session row has gradeMode = true from a prior session-start.
      delete process.env.CLEO_SESSION_GRADE;
      mockResolveCurrentSession.mockResolvedValue({ id: 'sess-grade', gradeMode: true });

      const middleware = createAudit();
      const response = makeResponse({ meta: { ...makeResponse().meta, gateway: 'query' } });
      const next = vi.fn(() => Promise.resolve(response));
      const request = makeRequest({ gateway: 'query' });

      await middleware(request, next);

      await settleWrite();
      expect(mockLogInfo).toHaveBeenCalledOnce();
      expect(mockInsert).toHaveBeenCalled();
    });

    it('should NOT audit queries when durable gradeMode is false', async () => {
      delete process.env.CLEO_SESSION_GRADE;
      mockResolveCurrentSession.mockResolvedValue({ id: 'sess-normal', gradeMode: false });

      const middleware = createAudit();
      const response = makeResponse({ meta: { ...makeResponse().meta, gateway: 'query' } });
      const next = vi.fn(() => Promise.resolve(response));
      const request = makeRequest({ gateway: 'query' });

      await middleware(request, next);

      // Wait for fire-and-forget promises
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockLogInfo).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('should fail-open: DB lookup failure does not crash pipeline', async () => {
      delete process.env.CLEO_SESSION_GRADE;
      mockResolveCurrentSession.mockRejectedValueOnce(new Error('DB unavailable'));

      const middleware = createAudit();
      const response = makeResponse();
      const next = vi.fn(() => Promise.resolve(response));
      const request = makeRequest();

      // Must not throw
      const result = await middleware(request, next);
      await settleWrite();

      expect(result).toBe(response);
      // Mutations still logged even after failed grade-mode lookup
      expect(mockLogInfo).toHaveBeenCalled();
    });

    it('should fail-open for query: DB failure → no audit (not a crash)', async () => {
      delete process.env.CLEO_SESSION_GRADE;
      mockResolveCurrentSession.mockRejectedValueOnce(new Error('DB unavailable'));

      const middleware = createAudit();
      const response = makeResponse({ meta: { ...makeResponse().meta, gateway: 'query' } });
      const next = vi.fn(() => Promise.resolve(response));
      const request = makeRequest({ gateway: 'query' });

      // Must not throw
      const result = await middleware(request, next);

      // Wait for fire-and-forget promises
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(result).toBe(response);
      // Queries not audited when grade-mode lookup fails open
      expect(mockLogInfo).not.toHaveBeenCalled();
      expect(mockInsert).not.toHaveBeenCalled();
    });
  });

  describe('secret redaction on succeeded and failed mutations (T15383)', () => {
    it('redacts ownerCaller, password, token, secret, and keyMaterial on BOTH succeeded and failed audit rows', async () => {
      const middleware = createAudit();
      const secretPassword = 'owner-plaintext-password-999';
      const secretToken = 'scrypt$v1$00112233$44556677';
      const secretKey = 'ed25519-private-key-material';

      const baseParams = {
        taskId: 'T15383',
        title: 'Owner severity task',
        severity: 'P1',
        ownerCaller: {
          password: secretPassword,
          session: { id: 'ses_owner', name: 'owner', token: secretToken },
        },
        password: secretPassword,
        ownerAuthToken: secretToken,
        clientSecret: 'super-secret-value',
        keyMaterial: secretKey,
      };

      // 1. Succeeded mutation
      await middleware(
        makeRequest({ params: baseParams }),
        vi.fn(() => Promise.resolve(makeResponse())),
      );
      await settleWrite();

      // 2. Failed mutation (still writes to tasks_audit_log!)
      await middleware(
        makeRequest({ operation: 'update', params: baseParams }),
        vi.fn(() =>
          Promise.resolve(
            makeResponse({
              success: false,
              data: undefined,
              error: {
                code: 'E_OWNER_ONLY',
                exitCode: 40,
                message: `failed with --password=${secretPassword} Authorization: Bearer ${secretToken}`,
              },
            }),
          ),
        ),
      );
      await vi.waitFor(() => expect(mockInsertValues).toHaveBeenCalledTimes(2));

      for (const call of mockInsertValues.mock.calls as Array<[Record<string, unknown>]>) {
        const serialized = JSON.stringify(call[0]);
        expect(serialized).not.toContain(secretPassword);
        expect(serialized).not.toContain(secretToken);
        expect(serialized).not.toContain('super-secret-value');
        expect(serialized).not.toContain(secretKey);
        const parsedDetails = JSON.parse(String(call[0]!['detailsJson'])) as Record<
          string,
          unknown
        >;
        expect(parsedDetails['ownerCaller']).toBe('[REDACTED]');
        expect(parsedDetails['password']).toBe('[REDACTED]');
        expect(parsedDetails['ownerAuthToken']).toBe('[REDACTED]');
        expect(parsedDetails['clientSecret']).toBe('[REDACTED]');
        expect(parsedDetails['keyMaterial']).toBe('[REDACTED]');
      }
    });
  });
});
