/**
 * agentmbx/core transport seam (Unified MCP Hub Phase 1.6): the in-process
 * adapter maps send/inbox onto an agentmbx/core-shaped Mailbox, never throws,
 * and always closes the mailbox it opened.
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { describe, expect, it, vi } from 'vitest';
import { CleoError } from '../../errors.js';
import {
  AGENTMBX_CORE_TARGET,
  type AgentMbxCoreMailbox,
  type AgentMbxCoreSendInput,
  type AgentMbxTransport,
  createAgentMbxClient,
  createAgentMbxCoreTransport,
} from '../agentmbx.js';

interface Fake {
  opened: Array<{ as: string; cli?: string; session?: string }>;
  sent: AgentMbxCoreSendInput[];
  closed: number;
  open: (sel: { as: string; cli?: string; session?: string }) => AgentMbxCoreMailbox;
}

function fake(
  opts: { sendThrows?: unknown; inboxThrows?: unknown; duplicate?: boolean } = {},
): Fake {
  const f: Fake = {
    opened: [],
    sent: [],
    closed: 0,
    open: (sel) => {
      f.opened.push(sel);
      return {
        send(input) {
          if (opts.sendThrows) throw opts.sendThrows;
          f.sent.push(input);
          return { duplicate: opts.duplicate === true, id: 'm-1', receipt_token: 'rt-1' };
        },
        inbox() {
          if (opts.inboxThrows) throw opts.inboxThrows;
          return [{ id: 'm-9', from: 'cleo-lead', subject: 'hi', kind: 'message' } as never];
        },
        close() {
          f.closed += 1;
        },
      };
    },
  };
  return f;
}

describe('agentmbx/core transport seam', () => {
  it('targets agentmbx ^0.5.64 (first release exporting ./core)', () => {
    expect(AGENTMBX_CORE_TARGET).toBe('^0.5.64');
  });

  it('the CLI client and the core adapter share the AgentMbxTransport shape', () => {
    const cli: AgentMbxTransport = createAgentMbxClient(async () => ({
      missing: true,
      exitCode: null,
      stdout: '',
      stderr: '',
    }));
    const core: AgentMbxTransport = createAgentMbxCoreTransport(fake().open);
    expect(typeof cli.send).toBe('function');
    expect(typeof core.inbox).toBe('function');
  });

  it('send maps fields, asks for a receipt token, and closes the mailbox', async () => {
    const f = fake();
    const t = createAgentMbxCoreTransport(f.open);
    const res = await t.send({
      as: 'cleo-rpc',
      to: 'grok-bot, cleo-lead',
      subject: 's',
      body: 'b',
      kind: 'reply',
      replyTo: 'm-0',
      idempotencyKey: 'k1',
      session: { cli: 'claude', session: 's-1' },
    });
    expect(res).toEqual({ ok: true, value: { id: 'm-1', receiptToken: 'rt-1', duplicate: false } });
    expect(f.opened).toEqual([{ as: 'cleo-rpc', cli: 'claude', session: 's-1' }]);
    expect(f.sent[0]).toEqual({
      to: ['grok-bot', 'cleo-lead'],
      subject: 's',
      body: 'b',
      kind: 'reply',
      replyTo: 'm-0',
      idempotencyKey: 'k1',
      receiptToken: true,
    });
    expect(f.closed).toBe(1);
  });

  it('shares the in-flight role guard per transport', async () => {
    const f = fake();
    const guard = vi
      .spyOn(await import('../../sessions/role-guard.js'), 'assertSessionHolder')
      .mockResolvedValue(undefined);
    try {
      const t = createAgentMbxCoreTransport(f.open);
      const input = { as: 'cleo-rpc', to: 'cleo-lead', subject: 's', body: 'b' };
      const results = await Promise.all([t.send(input), t.send(input)]);
      expect(results.map((result) => result.ok)).toEqual([true, true]);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(f.sent).toHaveLength(2);
    } finally {
      guard.mockRestore();
    }
  });

  it.each([
    { name: 'allow then duplicate', sequence: ['allow', 'duplicate'], expected: [true, false] },
    {
      name: 'transient failure then duplicate',
      sequence: ['unavailable', 'duplicate'],
      expected: [true, false],
    },
    { name: 'duplicate then valid', sequence: ['duplicate', 'allow'], expected: [false, true] },
  ])('rechecks the settled guard: $name', async ({ sequence, expected }) => {
    const f = fake();
    const outcomes = [...sequence];
    const guard = vi
      .spyOn(await import('../../sessions/role-guard.js'), 'assertSessionHolder')
      .mockImplementation(async () => {
        const next = outcomes.shift() ?? 'allow';
        if (next === 'duplicate') {
          throw new CleoError(ExitCode.SESSION_AMBIGUOUS, 'ses_holder holds agent:worker', {
            codeName: 'E_SESSION_DUPLICATE_HOLDER',
          });
        }
        if (next === 'unavailable') throw new Error('store unavailable');
      });
    try {
      const t = createAgentMbxCoreTransport(f.open);
      const input = { as: 'cleo-rpc', to: 'cleo-lead', subject: 's', body: 'b' };
      const first = await t.send(input);
      const second = await t.send(input);
      expect([first.ok, second.ok]).toEqual(expected);
      expect(guard).toHaveBeenCalledTimes(2);
      expect(f.sent).toHaveLength(expected.filter(Boolean).length);
    } finally {
      guard.mockRestore();
    }
  });

  it('routes signed task metadata through the bound node without dropping it', async () => {
    const f = fake();
    const drafts: Record<string, unknown>[] = [];
    const open: typeof f.open = (selection) => {
      const mailbox = f.open(selection);
      return {
        ...mailbox,
        selection: { as: selection.as },
        node: {
          send: (draft) => {
            drafts.push(draft);
            return { envelope: { id: 'task-1' } };
          },
        },
      };
    };
    const task = {
      v: 'task/v1',
      op: 'handoff',
      stage: 'applied',
      task: 'T14981',
      seq: 3,
      epoch: 2,
      to: 'reviewer@host-b',
    } as const;
    const result = await createAgentMbxCoreTransport(open).send({
      as: 'cleo-rpc',
      to: 'task:T14981',
      project: '/work/shop',
      subject: 'task/v1 T14981 handoff applied',
      body: 'CLEO handoff applied',
      kind: 'task',
      needsReply: true,
      idempotencyKey: 'task-key-3',
      metadata: { task },
    });
    expect(result).toEqual({
      ok: true,
      value: { id: 'task-1', receiptToken: null, duplicate: false },
    });
    expect(f.sent).toHaveLength(0);
    expect(drafts).toEqual([
      {
        from: 'cleo-rpc',
        to: ['task:T14981'],
        project: '/work/shop',
        subject: 'task/v1 T14981 handoff applied',
        body: 'CLEO handoff applied',
        kind: 'task',
        reply_to: '',
        needs_reply: true,
        metadata: { task },
      },
    ]);
    expect(f.closed).toBe(1);
  });

  it('fails closed rather than dropping task metadata on an unsigned transport', async () => {
    const task = {
      v: 'task/v1',
      op: 'done',
      stage: 'applied',
      task: 'T14981',
      seq: 1,
    } as const;
    const runnerCalls: string[][] = [];
    const cli = createAgentMbxClient(async (args) => {
      runnerCalls.push([...args]);
      return { missing: false, exitCode: 0, stdout: '{}', stderr: '' };
    });
    expect(
      await cli.send({
        as: 'cleo-rpc',
        to: 'cleo-lead',
        subject: 's',
        body: 'b',
        metadata: { task },
      }),
    ).toEqual({
      ok: false,
      warning: 'task/v1 metadata requires the in-process agentmbx/core transport',
    });
    expect(runnerCalls).toHaveLength(0);
    const f = fake();
    const core = createAgentMbxCoreTransport(f.open);
    expect(
      await core.send({
        as: 'cleo-rpc',
        to: 'cleo-lead',
        subject: 's',
        body: 'b',
        idempotencyKey: 'task-key',
        metadata: { task },
      }),
    ).toEqual({
      ok: false,
      warning: 'task/v1 metadata sends require the bound signed AgentMBX node',
    });
    expect(f.sent).toHaveLength(0);
    expect(f.closed).toBe(1);
  });

  it('send reports a duplicate idempotency key', async () => {
    const res = await createAgentMbxCoreTransport(fake({ duplicate: true }).open).send({
      as: 'cleo-rpc',
      to: 'grok-bot',
      subject: 's',
      body: 'b',
      idempotencyKey: 'k1',
    });
    expect(res.ok && res.value.duplicate).toBe(true);
  });

  it('returns the original message when the signed node reports an idempotent duplicate', async () => {
    const err = Object.assign(new Error('already sent'), {
      code: 'IDEMPOTENT_DUPLICATE',
      id: 'm-original',
    });
    const f = fake({ sendThrows: err });
    const res = await createAgentMbxCoreTransport(f.open).send({
      as: 'cleo-rpc',
      to: 'grok-bot',
      subject: 's',
      body: 'b',
      idempotencyKey: 'k1',
    });
    expect(res).toEqual({
      ok: true,
      value: { id: 'm-original', receiptToken: null, duplicate: true },
    });
    expect(f.closed).toBe(1);
  });

  it('send fails closed (no throw) with the MbxError code, and still closes', async () => {
    const err = Object.assign(new Error('mailbox busy'), { code: 'E_BUSY' });
    const f = fake({ sendThrows: err });
    const res = await createAgentMbxCoreTransport(f.open).send({
      as: 'cleo-rpc',
      to: 'grok-bot',
      subject: 's',
      body: 'b',
    });
    expect(res).toEqual({ ok: false, warning: 'agentmbx/core send failed: E_BUSY: mailbox busy' });
    expect(f.closed).toBe(1);
  });

  it('send rejects an invalid sender or empty recipient without opening a mailbox', async () => {
    const f = fake();
    const t = createAgentMbxCoreTransport(f.open);
    expect((await t.send({ as: 'Bad Name', to: 'x1', subject: 's', body: 'b' })).ok).toBe(false);
    expect((await t.send({ as: 'cleo-rpc', to: ' , ', subject: 's', body: 'b' })).ok).toBe(false);
    expect(f.opened).toHaveLength(0);
  });

  it('send fails closed when open itself throws', async () => {
    const t = createAgentMbxCoreTransport(() => {
      throw new Error('no store');
    });
    const res = await t.send({ as: 'cleo-rpc', to: 'grok-bot', subject: 's', body: 'b' });
    expect(res).toEqual({ ok: false, warning: 'agentmbx/core send failed: no store' });
  });

  it('inbox passes the provider session and trims items to id/from/subject', async () => {
    const f = fake();
    const res = await createAgentMbxCoreTransport(f.open).inbox('cleo-rpc', {
      cli: 'claude',
      session: 's-1',
    });
    expect(res).toEqual({ ok: true, value: [{ id: 'm-9', from: 'cleo-lead', subject: 'hi' }] });
    expect(f.opened).toEqual([{ as: 'cleo-rpc', cli: 'claude', session: 's-1' }]);
    expect(f.closed).toBe(1);
  });

  it('inbox fails closed on errors and refuses owner-grant reads (CLI-only)', async () => {
    const f = fake({ inboxThrows: new Error('no lease') });
    const t = createAgentMbxCoreTransport(f.open);
    expect(await t.inbox('cleo-rpc')).toEqual({
      ok: false,
      warning: 'agentmbx/core inbox failed: no lease',
    });
    expect(f.closed).toBe(1);
    const grant = await t.inbox('cleo-rpc', undefined, { ownerGrant: true });
    expect(grant.ok).toBe(false);
    expect(f.opened).toHaveLength(1);
  });
});

describe('agentmbx/core transport seam: async (stateless relay client) shape', () => {
  /** A mailbox whose every method returns a promise, like the upcoming relay client. */
  function asyncFake(
    opts: { sendRejects?: unknown; inboxRejects?: unknown; openRejects?: unknown } = {},
  ) {
    const f = { sent: [] as AgentMbxCoreSendInput[], closed: 0, opened: 0 };
    const open = async (): Promise<AgentMbxCoreMailbox> => {
      f.opened += 1;
      if (opts.openRejects) throw opts.openRejects;
      return {
        send: async (input) => {
          if (opts.sendRejects) throw opts.sendRejects;
          f.sent.push(input);
          return { duplicate: false, id: 'm-async', receipt_token: 'rt-async' };
        },
        inbox: async () => {
          if (opts.inboxRejects) throw opts.inboxRejects;
          return [{ id: 'm-7', from: 'cleo-lead', subject: 'hi' }];
        },
        close: async () => {
          f.closed += 1;
        },
      };
    };
    return { f, open };
  }

  it('awaits an async opener, send and close', async () => {
    const { f, open } = asyncFake();
    const t = createAgentMbxCoreTransport(open);
    const res = await t.send({ as: 'cleo-worker', to: 'cleo-lead', subject: 's', body: 'b' });
    expect(res).toEqual({
      ok: true,
      value: { id: 'm-async', receiptToken: 'rt-async', duplicate: false },
    });
    expect(f.sent).toHaveLength(1);
    expect(f.closed).toBe(1);
  });

  it('awaits an async inbox and close', async () => {
    const { f, open } = asyncFake();
    const res = await createAgentMbxCoreTransport(open).inbox('cleo-worker');
    expect(res).toEqual({ ok: true, value: [{ id: 'm-7', from: 'cleo-lead', subject: 'hi' }] });
    expect(f.closed).toBe(1);
  });

  it('turns async rejections into warnings (no throw) and still closes', async () => {
    const send = asyncFake({
      sendRejects: Object.assign(new Error('relay down'), { code: 'RELAY' }),
    });
    const sent = await createAgentMbxCoreTransport(send.open).send({
      as: 'cleo-worker',
      to: 'cleo-lead',
      subject: 's',
      body: 'b',
    });
    expect(sent).toMatchObject({ ok: false });
    if (!sent.ok) expect(sent.warning).toContain('RELAY: relay down');
    expect(send.f.closed).toBe(1);

    const inbox = asyncFake({ inboxRejects: new Error('x') });
    const inboxRes = await createAgentMbxCoreTransport(inbox.open).inbox('cleo-worker');
    expect(inboxRes).toMatchObject({ ok: false });
    expect(inbox.f.closed).toBe(1);
    const opened = asyncFake({ openRejects: new Error('no store') });
    const res = await createAgentMbxCoreTransport(opened.open).inbox('cleo-worker');
    expect(res).toMatchObject({ ok: false });
    expect(opened.f.closed).toBe(0);
  });
});
