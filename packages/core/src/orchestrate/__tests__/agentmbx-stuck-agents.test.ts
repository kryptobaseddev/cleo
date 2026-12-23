/**
 * Live-but-stuck agent alarm (T14924): a mailbox held by a live session that
 * has unacked mail and no activity past the threshold, or whose woken work
 * mail went untaken, is listed and named in the briefing line; a failed wake
 * is reported as failed, never as pending.
 *
 * @task T14924
 */

import { describe, expect, it } from 'vitest';
import { listStuckAgents, type MbxRunner, stuckAgentsLine } from '../agentmbx.js';

const ROOT = '/work/proj';
const NOW = new Date('2026-12-15T04:00:00.000Z');

const identity = (o: Record<string, unknown>) => ({
  state: 'held',
  registered: true,
  retired: false,
  unread: 0,
  projects: [ROOT],
  repo: { repo_root: ROOT },
  holder: { cli: 'claude', session_id: 's', pid: 1 },
  last_activity: NOW.toISOString(),
  ...o,
});

const LIST = JSON.stringify({
  host: 'mac',
  identities: [
    // Stalled ~40 h with two unacked messages: stuck.
    identity({
      name: 'stalled-lead',
      unread: 2,
      reason: 'held by live claude session x, last mbx activity 2400 min ago',
    }),
    // Recent activity: not stuck even with mail.
    identity({
      name: 'busy-worker',
      unread: 3,
      reason: 'held by live claude session y, last activity 4 min ago (transcript)',
    }),
    // Quiet but nothing waiting: not stuck.
    identity({
      name: 'quiet-empty',
      unread: 0,
      reason: 'held by live codex session z, last mbx activity 900 min ago',
    }),
    // Recently active, but a wake for work mail went untaken: stuck (failed wake).
    identity({
      name: 'woken-codex',
      unread: 1,
      holder: { cli: 'codex', session_id: 'c' },
      reason: 'held by live codex session c, last mbx activity 2 min ago',
    }),
    // No reason minutes: falls back to last_activity.
    identity({
      name: 'stamp-only',
      unread: 1,
      reason: 'held by live claude session w',
      last_activity: '2026-12-15T02:00:00.000Z',
    }),
    // Another project's stalled agent is not this briefing's.
    identity({
      name: 'other-proj',
      unread: 5,
      projects: ['/work/other'],
      repo: { repo_root: '/work/other' },
      reason: 'held by live claude session o, last mbx activity 999 min ago',
    }),
    // Idle (conversation ended) is not "live".
    identity({
      name: 'idle-box',
      state: 'idle',
      unread: 4,
      reason: 'held … no mbx activity for 300 min',
    }),
  ],
});

const ROSTER = [
  'stalled-lead@mac\tlive\tlead\tclaude\t2026-12-13T12:00:00Z\tdesc\theld by live claude session x, last mbx activity 2400 min ago',
  'woken-codex@mac\tlive\tworker\tcodex\t2026-12-15T03:58:00Z\t\theld by live codex session c; 1 woken work message(s) untaken for over 15 min: the session may be stuck',
  'woken-codex@other\tremote\t\t\t\t\t',
].join('\n');

const runner =
  (roster: { exitCode: number; stdout: string }): MbxRunner =>
  async (args) =>
    args[0] === 'agents'
      ? { missing: false, exitCode: roster.exitCode, stdout: roster.stdout, stderr: '' }
      : { missing: false, exitCode: 0, stdout: LIST, stderr: '' };

describe('listStuckAgents (T14924)', () => {
  it('flags idle holders only for explicit local untaken work (T14956)', async () => {
    const idle =
      'idle-box@mac\tidle\tworker\tclaude\tstamp\tdesc\tidle; 2 woken work message(s) untaken for over 15 min';
    const read = (line: string) =>
      listStuckAgents(ROOT, { runner: runner({ exitCode: 0, stdout: line }), now: NOW });
    const result = await read(idle);
    expect(result.ok && result.value).toContainEqual(
      expect.objectContaining({ name: 'idle-box', idle: true, failedWakes: 2 }),
    );
    if (result.ok) expect(stuckAgentsLine(result.value)).toContain('idle-box (claude-code: idle');
    for (const row of [
      idle.replace('@mac', '@other'),
      idle.replace('\tidle\t', '\toffline\t'),
      idle.replace('2 woken', '0 woken'),
    ]) {
      const got = await read(row);
      expect(got.ok && got.value.some((a) => a.name === 'idle-box')).toBe(false);
    }
  });

  it('lists a stalled live agent with unacked mail and a failed wake, nothing else', async () => {
    const r = await listStuckAgents(ROOT, {
      runner: runner({ exitCode: 0, stdout: ROSTER }),
      now: NOW,
    });
    expect(r).toEqual({
      ok: true,
      value: [
        {
          name: 'stalled-lead',
          harness: 'claude-code',
          quietMinutes: 2400,
          unackedMail: 2,
          failedWakes: 0,
        },
        { name: 'woken-codex', harness: 'codex', quietMinutes: 2, unackedMail: 1, failedWakes: 1 },
        {
          name: 'stamp-only',
          harness: 'claude-code',
          quietMinutes: 120,
          unackedMail: 1,
          failedWakes: 0,
        },
      ],
    });
  });

  it('reports failed wakes as unknown when the roster cannot be read', async () => {
    const r = await listStuckAgents(ROOT, {
      runner: runner({ exitCode: 1, stdout: '' }),
      now: NOW,
      quietMinutes: 60,
    });
    expect(r.ok && r.value.map((a) => [a.name, a.failedWakes])).toEqual([
      ['stalled-lead', null],
      ['stamp-only', null],
    ]);
  });

  it('warns without throwing when agentmbx is absent', async () => {
    const r = await listStuckAgents(ROOT, {
      runner: async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' }),
    });
    expect(r).toEqual({ ok: false, warning: 'agentmbx is not installed (not on PATH)' });
  });

  it('names a failed wake as FAILED in the briefing line, and is silent when none', async () => {
    expect(stuckAgentsLine([])).toBeNull();
    const line = stuckAgentsLine([
      { name: 'woken-codex', harness: 'codex', quietMinutes: 2, unackedMail: 1, failedWakes: 1 },
    ]);
    expect(line).toContain('W_STUCK_AGENTS: 1 agent(s) show live but look stuck');
    expect(line).toContain('wake FAILED for 1 work message(s)');
    expect(line).not.toContain('pending');
  });
});
