/**
 * The session resolver reports an unattributed CLI mutation (T12500).
 *
 * An unbound caller's mutation used to proceed with no session and no word:
 * attribution was dropped and the lifecycle epic-scope guard had nothing to
 * check. The resolver now hands such requests to an `onUnboundMutation` hook,
 * which the CLI uses to warn on stderr (never stdout — ADR-086).
 *
 * @task T12500
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '@cleocode/core/errors';
import * as terminal from '@cleocode/core/sessions/terminal-identity';
import { createTestDb } from '@cleocode/core/store/__tests__/test-db-helper';
import { bindTerminalToSession, getSession } from '@cleocode/core/store/session-store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliDispatcher } from '../../adapters/cli.js';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createSessionResolver } from '../session-resolver.js';

function makeRequest(
  gateway: DispatchRequest['gateway'],
  domain: string,
  source: DispatchRequest['source'] = 'cli',
): DispatchRequest {
  return { gateway, domain, operation: 'op', params: {}, source, requestId: 'req-1' };
}

const ok: DispatchResponse = {
  meta: {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'op',
    timestamp: '2026-09-27T00:00:00.000Z',
    duration_ms: 1,
    source: 'cli',
    requestId: 'req-1',
  },
  success: true,
  data: {},
};

describe('createSessionResolver — unbound mutations (T12500)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    'end',
    'suspend',
  ])('T15875: a duplicate can %s only its own distinct session', async (operation) => {
    const env = await createTestDb();
    const holder = 'ses_20261226000000_aaaaaa';
    const copy = 'ses_20261226000001_bbbbbb';
    const identity = vi.spyOn(terminal, 'resolveTerminalKeys').mockReturnValue([]);
    try {
      vi.stubEnv('CLEO_ROOT', env.tempDir);
      vi.stubEnv('CLEO_SESSION_ID', copy);
      for (const id of [holder, copy]) {
        await env.accessor.upsertSingleSession({
          id,
          name: id,
          agentHandle: 'secretary',
          status: 'active',
          startedAt: new Date().toISOString(),
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
        });
      }
      const dispatcher = createCliDispatcher();
      const run = (params: DispatchRequest['params']) =>
        dispatcher.dispatch({ ...makeRequest('mutate', 'session'), operation, params });
      expect((await run({ sessionId: holder })).error?.message).toContain(holder);
      if (operation === 'end') {
        expect((await run({ stale: '1d', apply: true })).error?.message).toContain(holder);
      }

      // Even a losing session can be shared by two harnesses. Only its owner can close it.
      const harness = (pid: number): terminal.TerminalKey => ({
        key: `harness:codex:${pid}@${terminal.readProcessEntry(pid)?.startedAt}`,
        kind: 'harness',
        source: 'process',
      });
      const owner = harness(process.pid);
      await bindTerminalToSession(copy, env.tempDir, [owner]);
      identity.mockReturnValue([harness(process.ppid)]);
      const self = operation === 'end' ? {} : { sessionId: copy };
      expect((await run(self)).error?.message).toContain(`pid ${process.pid}`);
      identity.mockReturnValue([owner]);
      expect(await run(self)).toMatchObject({ success: true });
      expect((await getSession(copy, env.tempDir))?.status).toBe(
        operation === 'end' ? 'ended' : 'suspended',
      );
      expect((await getSession(holder, env.tempDir))?.status).toBe('active');
    } finally {
      identity.mockRestore();
      await env.cleanup();
    }
  });

  it('calls the hook for an unbound CLI mutation and still runs it', async () => {
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const hook = vi.fn(async () => undefined);
    const next = vi.fn(async () => ok);
    const resolver = createSessionResolver(async () => null, hook);

    const res = await resolver(makeRequest('mutate', 'tasks'), next);

    expect(res).toBe(ok);
    expect(next).toHaveBeenCalledOnce();
    expect(hook).toHaveBeenCalledOnce();
  });

  it('does not call the hook for a bound mutation, a query, or the session domain', async () => {
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const hook = vi.fn(async () => undefined);
    const next = vi.fn(async () => ok);

    await createSessionResolver(async () => 'ses_bound', hook)(
      makeRequest('mutate', 'tasks'),
      next,
    );
    await createSessionResolver(async () => null, hook)(makeRequest('query', 'tasks'), next);
    await createSessionResolver(async () => null, hook)(makeRequest('mutate', 'session'), next);

    expect(hook).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('binds the request to an implicitly started session and skips the warning (T14996)', async () => {
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const warn = vi.fn(async () => undefined);
    const next = vi.fn(async () => ok);
    const req = makeRequest('mutate', 'tasks');
    const resolver = createSessionResolver(
      async () => null,
      warn,
      async () => 'ses_implicit',
    );

    await expect(resolver(req, next)).resolves.toBe(ok);
    expect(req.sessionId).toBe('ses_implicit');
    expect(warn).not.toHaveBeenCalled();

    // No session started (or the start threw): the call stays unbound and is warned about.
    const unbound = makeRequest('mutate', 'tasks');
    await createSessionResolver(
      async () => null,
      warn,
      async () => {
        throw new Error('no store');
      },
    )(unbound, next);
    expect(unbound.sessionId).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('T15777: refuses an ambiguous restart without dispatching an unbound mutation', async () => {
    const next = vi.fn(async () => ok);
    const details = { field: 'sessionId', candidates: ['ses_one', 'ses_two'] };
    const fix = 'cleo session resume <id>';
    const resolver = createSessionResolver(
      async () => null,
      vi.fn(),
      async () => {
        throw new CleoError(ExitCode.SESSION_AMBIGUOUS, 'Several sessions match', { details, fix });
      },
    );
    expect(await resolver(makeRequest('mutate', 'tasks'), next)).toMatchObject({
      success: false,
      error: { code: 'E_SESSION_AMBIGUOUS', details, fix },
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('never fails the command when the hook throws', async () => {
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const next = vi.fn(async () => ok);
    const resolver = createSessionResolver(
      async () => null,
      async () => {
        throw new Error('boom');
      },
    );
    await expect(resolver(makeRequest('mutate', 'tasks'), next)).resolves.toBe(ok);
  });
});
