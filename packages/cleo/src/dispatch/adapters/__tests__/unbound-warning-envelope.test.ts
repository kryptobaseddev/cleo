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

import { once } from 'node:events';
import { Writable } from 'node:stream';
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
    // A real stream write may carry a callback, (chunk, cb) or (chunk, encoding, cb): honour it,
    // or a caller waiting on the flush callback hangs (T14890 nit 3).
    const capture =
      (sink: string[]) =>
      (chunk: string | Uint8Array, encodingOrCb?: unknown, cb?: unknown): boolean => {
        sink.push(String(chunk));
        const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        if (typeof done === 'function') done();
        return true;
      };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture(out) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture(err) as never);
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

  it('--human --quiet drops the stderr line too, and queues nothing (T14890 nit 2)', async () => {
    setFormatContext({ format: 'human', source: 'flag', quiet: true });
    await warnUnboundMutation(req);
    expect(err.join('')).toBe('');
    expect(drainWarnings()).toBeUndefined();
  });

  it('human mode delivers its one line, whole, through a real stream that flushes asynchronously (T14890 nit 3)', async () => {
    // The product code writes to a real Writable (async flush, callback-style writes); a
    // mock that records chunks would pass even if the line were split, doubled or lost.
    const flushed: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        setImmediate(() => {
          flushed.push(String(chunk));
          cb();
        });
      },
    });
    vi.mocked(process.stderr.write).mockImplementation(((
      chunk: string | Uint8Array,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => sink.write(chunk, encodingOrCb as never, cb as never)) as never);
    setFormatContext({ format: 'human', source: 'flag', quiet: false });
    await warnUnboundMutation(req);
    sink.end();
    await once(sink, 'finish');
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toMatch(
      /^\[cleo\] warning: no session is bound to this terminal; tasks\.add .*\n$/,
    );
    expect(drainWarnings()).toBeUndefined();
  });

  it('--quiet drops it in both places (AC3)', async () => {
    setFormatContext({ format: 'json', source: 'flag', quiet: true });
    await warnUnboundMutation(req);
    expect(err.join('')).toBe('');
    expect(drainWarnings()).toBeUndefined();
  });
});
