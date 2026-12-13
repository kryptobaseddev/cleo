/**
 * agentmbx/core transport seam (Unified MCP Hub Phase 1.6): the in-process
 * adapter maps send/inbox onto an agentmbx/core-shaped Mailbox, never throws,
 * and always closes the mailbox it opened.
 */

import { describe, expect, it } from 'vitest';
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
    });
    expect(res).toEqual({ ok: true, value: { id: 'm-1', receiptToken: 'rt-1', duplicate: false } });
    expect(f.opened).toEqual([{ as: 'cleo-rpc' }]);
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
