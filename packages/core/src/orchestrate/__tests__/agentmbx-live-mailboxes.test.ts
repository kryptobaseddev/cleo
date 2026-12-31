/**
 * The host's live local mailboxes for Nexus host presence (T14884), read
 * through the agentmbx adapter: held → online, idle → idle, harness from the
 * holder CLI, nothing but name/harness/status returned. A worker spawned by
 * `cleo orchestrate spawn` that claims a mailbox appears here with its
 * harness, so the listener's presence post lists it in the hub directory
 * (wake_mode listener). Short `<agent>@<handle>` addresses pass the adapter's
 * send untouched (Nexus resolves them).
 *
 * @task T14884
 */

import { describe, expect, it } from 'vitest';
import {
  createAgentMbxClient,
  harnessOfMbxCli,
  listLiveMailboxes,
  listMailboxHolders,
  type MbxRunner,
} from '../agentmbx.js';

const identity = (o: Record<string, unknown>) => ({
  registered: true,
  retired: false,
  description: 'private description',
  projects: ['/Users/someone/private/path'],
  reason: 'held by live claude session 0a076146-secret-session',
  ...o,
});

const LIST = JSON.stringify({
  host: 'mini',
  identities: [
    identity({
      name: 'claude-dev',
      state: 'held',
      holder: { cli: 'claude', session_id: 's1', pid: 1 },
    }),
    identity({
      name: 'codex-worker-t1',
      state: 'held',
      holder: { cli: 'codex', session_id: 's2', pid: 2 },
    }),
    identity({ name: 'opencode-qa', state: 'idle', holder: { cli: 'opencode', session_id: 's3' } }),
    identity({ name: 'free-box', state: 'available' }),
    identity({ name: 'gone', state: 'held', retired: true, holder: { cli: 'claude' } }),
    identity({ name: 'legacy-x', state: 'held', registered: false, holder: { cli: 'claude' } }),
    identity({ name: 'no-holder', state: 'held' }),
  ],
});

describe('listMailboxHolders (T16276)', () => {
  const read = (over: Partial<Awaited<ReturnType<MbxRunner>>>) =>
    listMailboxHolders('/p', async () => ({
      missing: false,
      exitCode: 0,
      stdout: '{"identities":[]}',
      stderr: '',
      ...over,
    }));
  const list = (...identities: unknown[]) => ({ stdout: JSON.stringify({ identities }) });

  it('names each holder, and none when AgentMBX is absent', async () => {
    const holder = { cli: 'claude', session_id: 's1', pid: 1 };
    const rows = [
      identity({ name: 'a', state: 'held', holder }),
      identity({ name: 'b', state: 'available', holder }),
      identity({ name: 'c', state: 'held', registered: false }),
      identity({ name: 'd', state: 'held', retired: true }),
    ];
    expect(await read(list(...rows))).toEqual({
      ok: true,
      value: [{ name: 'a', cli: 'claude', session: 's1', pid: 1 }],
    });
    expect(await read({ missing: true, exitCode: null })).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['a temporary failure', { exitCode: 75 }],
    ['a timeout', { exitCode: null }],
    ['no JSON', { stdout: 'busy' }],
    ['no list', { stdout: '{}' }],
    ['a row that is no object', list(null)],
    ['a held mailbox without its holder', list(identity({ name: 'a', state: 'held' }))],
    ['a mailbox without a state', list(identity({ name: 'a' }))],
  ])('does not take %s for no holder', async (_, over) => {
    expect((await read(over)).ok).toBe(false);
  });
});

describe('listLiveMailboxes', () => {
  it('adds the lifetime, role and task AgentMBX stores, and no older role alone (T16374)', async () => {
    const held = { state: 'held', holder: { cli: 'codex' } };
    const identities = [
      identity({ name: 'proj-t1', ...held, lifetime: 'ephemeral', role: 'worker', task: 'T1' }),
      identity({ name: 'proj-lead', ...held, lifetime: 'persistent', role: 'lead', task: null }),
      identity({ name: 'older', ...held, lifetime: null, role: 'executor' }),
    ];
    const r = await listLiveMailboxes(async () => ({
      missing: false,
      exitCode: 0,
      stdout: JSON.stringify({ identities }),
      stderr: '',
    }));
    const row = { harness: 'codex', status: 'online' };
    expect(r).toEqual({
      ok: true,
      value: [
        { ...row, name: 'proj-t1', lifetime: 'ephemeral', role: 'worker', task: 'T1' },
        { ...row, name: 'proj-lead', lifetime: 'persistent', role: 'lead' },
        { ...row, name: 'older' },
      ],
    });
  });

  it('reads `identity list --all --json` and returns name, harness and status only', async () => {
    const seen: string[][] = [];
    let timeoutMs: number | undefined;
    const runner: MbxRunner = async (args, opts) => {
      seen.push([...args]);
      timeoutMs = opts?.timeoutMs;
      return { missing: false, exitCode: 0, stdout: LIST, stderr: '' };
    };
    const r = await listLiveMailboxes(runner);
    expect(seen).toEqual([['identity', 'list', '--all', '--json']]);
    expect(timeoutMs).toBe(10_000);
    expect(r).toEqual({
      ok: true,
      value: [
        { name: 'claude-dev', harness: 'claude-code', status: 'online' },
        { name: 'codex-worker-t1', harness: 'codex', status: 'online' },
        { name: 'opencode-qa', harness: 'opencode', status: 'idle' },
      ],
    });
    const text = JSON.stringify(r);
    for (const secret of ['s1', 'session', 'private', '/Users/'])
      expect(text).not.toContain(secret);
  });

  it.each([
    ['missing', { missing: true, exitCode: null }, 'agentmbx is not installed (not on PATH)'],
    ['timeout', { exitCode: null }, 'agentmbx identity list failed (exit killed)'],
    ['failed', { exitCode: 1, stderr: 'boom' }, 'agentmbx identity list failed (exit 1)'],
    ['failed', { stdout: 'not json' }, 'agentmbx identity list: no identities'],
  ])('fails closed with the cause %s (T16395)', async (cause, over, warning) => {
    const run = { missing: false, exitCode: 0, stdout: '', stderr: '', ...over };
    expect(await listLiveMailboxes(async () => run)).toEqual({ ok: false, cause, warning });
  });

  it('maps holder CLIs to Nexus harness names', () => {
    expect(harnessOfMbxCli('claude')).toBe('claude-code');
    expect(harnessOfMbxCli('Codex')).toBe('codex');
    expect(harnessOfMbxCli('opencode')).toBe('opencode');
  });
});

describe('short hub addresses through the adapter', () => {
  it('send passes <agent>@<handle> to agentmbx as given', async () => {
    const seen: string[][] = [];
    const mbx = createAgentMbxClient(async (args) => {
      seen.push([...args]);
      return { missing: false, exitCode: 0, stdout: '{"id":"m1"}', stderr: '' };
    });
    await mbx.send({ as: 'w1', to: 'claude-dev@keaton', subject: 's', body: 'b' });
    const to = seen[0]?.[(seen[0]?.indexOf('--to') ?? -2) + 1];
    expect(to).toBe('claude-dev@keaton');
  });
});
