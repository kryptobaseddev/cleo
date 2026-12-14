/**
 * The unbound-session warning rides inside the JSON envelope (T14866).
 *
 * Agents pipe cleo output into jq, often with 2>&1. A stderr warning line in
 * front of the envelope broke JSON.parse. In JSON mode the warning is now a
 * W_SESSION_UNBOUND entry in meta.warnings and nothing reaches stderr; human
 * mode keeps the one stderr line, and --quiet drops it.
 *
 * @task T14866
 */

import { drainWarnings } from '@cleocode/core/output';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFormatContext } from '../../../cli/format-context.js';
import { cliOutput } from '../../../cli/renderers/index.js';
import type { DispatchRequest } from '../../types.js';

vi.mock('@cleocode/core/store/session-store', async (orig) => ({
  ...(await orig<typeof import('@cleocode/core/store/session-store')>()),
  hasActiveSession: async () => true,
}));

const { warnUnboundMutation } = await import('../cli.js');

const req: DispatchRequest = {
  gateway: 'mutate',
  domain: 'tasks',
  operation: 'add',
  params: {},
  source: 'cli',
  requestId: 'req-14866',
};

describe('unbound-session warning placement (T14866)', () => {
  let out: string[];
  let err: string[];

  beforeEach(() => {
    drainWarnings();
    out = [];
    err = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      err.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    drainWarnings();
    setFormatContext({ format: 'json', source: 'default', quiet: false });
  });

  it('JSON mode: writes nothing to stderr and queues W_SESSION_UNBOUND (AC1)', async () => {
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await warnUnboundMutation(req);
    expect(err.join('')).toBe('');
    const warnings = drainWarnings() ?? [];
    expect(warnings.map((w) => w.code)).toContain('W_SESSION_UNBOUND');
    expect(warnings[0]?.message).toContain('tasks.add');
  });

  it('jq pipe with stderr merged: stdout+stderr parse as one envelope carrying the warning (AC2)', async () => {
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await warnUnboundMutation(req);
    cliOutput({ task: { id: 'T1' } }, { command: 'add', operation: 'tasks.add' });
    const merged = err.join('') + out.join('');
    const envelope = JSON.parse(merged.trim()) as {
      success: boolean;
      meta: { warnings?: { code: string }[] };
    };
    expect(envelope.success).toBe(true);
    expect(envelope.meta.warnings?.map((w) => w.code)).toContain('W_SESSION_UNBOUND');
  });

  it('human mode keeps the one stderr line and queues nothing (AC3)', async () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    await warnUnboundMutation(req);
    expect(err.join('')).toContain('[cleo] warning: no session is bound to this terminal');
    expect(drainWarnings()).toBeUndefined();
  });

  it('--quiet drops it in both places (AC3)', async () => {
    setFormatContext({ format: 'json', source: 'flag', quiet: true });
    await warnUnboundMutation(req);
    expect(err.join('')).toBe('');
    expect(drainWarnings()).toBeUndefined();
  });
});
