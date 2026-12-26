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

describe('listLiveMailboxes', () => {
  it('reads `identity list --all --json` and returns name, harness and status only', async () => {
    const seen: string[][] = [];
    const runner: MbxRunner = async (args) => {
      seen.push([...args]);
      return { missing: false, exitCode: 0, stdout: LIST, stderr: '' };
    };
    const r = await listLiveMailboxes(runner);
    expect(seen).toEqual([['identity', 'list', '--all', '--json']]);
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

  it('fails closed with a warning when agentmbx is absent or errors', async () => {
    expect(
      await listLiveMailboxes(async () => ({
        missing: true,
        exitCode: null,
        stdout: '',
        stderr: '',
      })),
    ).toEqual({ ok: false, warning: 'agentmbx is not installed (not on PATH)' });
    const failed = await listLiveMailboxes(async () => ({
      missing: false,
      exitCode: 1,
      stdout: '',
      stderr: 'boom',
    }));
    expect(failed.ok).toBe(false);
    const junk = await listLiveMailboxes(async () => ({
      missing: false,
      exitCode: 0,
      stdout: 'not json',
      stderr: '',
    }));
    expect(junk.ok).toBe(false);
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
