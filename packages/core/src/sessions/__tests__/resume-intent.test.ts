/**
 * Intent as a byproduct of normal work (T14997 · D11268): what `cleo resume`
 * shows per in-flight task is read from what agents already write, and a fresh
 * session in another harness, with no handoff doc and no session-end note,
 * picks up an in-flight PR train from it.
 *
 * @task T14997
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LinkedPr, ResumeMergeQueue, Session, Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeDecision } from '../../memory/decisions.js';
import * as mbx from '../../orchestrate/agentmbx.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { taskUpdate } from '../../tasks/update.js';
import { computeFittedResumeBoard, computeResumeBoard } from '../resume-board.js';
import {
  buildIntent,
  mbxIntentFromSearch,
  noteIntent,
  prBodySummary,
  readHeadCommits,
  readMbxIntents,
  waitOf,
} from '../resume-intent.js';
import { TERMINAL_KEY_SOURCES } from '../terminal-identity.js';

const AT = '2026-12-01T00:00:00.000Z';
const PAST = '2026-12-02T00:00:00.000Z';

describe('intent sources (T14997)', () => {
  it('reads the newest stamped task note', () => {
    expect(
      noteIntent(
        JSON.stringify(['2026-12-16 10:00:00 UTC: old', '2026-12-16 11:00:00 UTC: rebase #7']),
      ),
    ).toEqual({ source: 'note', at: '2026-12-16T11:00:00.000Z', text: 'rebase #7', ref: null });
    expect(noteIntent('[]')).toBeNull();
    expect(noteIntent('not json')).toBeNull();
  });

  it('takes the first prose line of a PR body, skipping headings and directives', () => {
    expect(
      prBodySummary('## Summary\n\nCloses: T1 AC1\n- Resume reads intent from notes.\nmore'),
    ).toBe('Resume reads intent from notes.');
    expect(prBodySummary('Refs: T1 AC1\n<!-- x -->')).toBeNull();
  });

  it('orders sources newest first and names each source', () => {
    const verdictPr: LinkedPr = {
      taskId: 'T1',
      prNumber: 7,
      headSha: 'h2',
      state: 'OPEN',
      ciState: 'success',
      refreshedAt: '2026-12-16T09:00:00.000Z',
      verdicts: [
        {
          id: 'V1',
          ac: 'AC1',
          verdict: 'met',
          reviewer: { sessionId: 's', agentId: 'rev' },
          headSha: 'h1',
          stale: true,
          createdAt: '2026-12-16T12:00:00.000Z',
        },
      ],
      staleVerdictCount: 1,
    };
    const intent = buildIntent({
      notesJson: JSON.stringify(['2026-12-16 11:00:00 UTC: waiting on CI']),
      commit: { sha: 'abc1234', at: '2026-12-16T10:00:00.000Z', subject: 'feat(T1): x' },
      linkedPrs: [verdictPr],
      prBodies: [{ number: 7, body: 'Adds x.', at: '2026-12-16T09:00:00.000Z' }],
      ownerQuestion: null,
      decisions: [
        {
          id: 'D9',
          decision: 'do not merge #7 until #6 lands',
          rationale: 'shared migration',
          decidedBy: 'owner',
          state: 'accepted',
          at: '2026-12-16T13:00:00.000Z',
        },
      ],
      mbx: null,
    });
    expect(intent.sources.map((s) => s.source)).toEqual([
      'decision',
      'verdict',
      'note',
      'commit',
      'pr',
    ]);
    expect(intent.latest).toMatchObject({
      source: 'decision',
      text: 'do not merge #7 until #6 lands (why: shared migration)',
      ref: 'D9',
    });
    expect(intent.sources[1]).toMatchObject({
      text: 'AC1 met on #7 by rev (stale head)',
      ref: 'V1',
    });
    expect(intent.sources[3]).toMatchObject({ ref: 'abc1234', text: 'feat(T1): x' });
    expect(intent.sources[4]).toMatchObject({ ref: '#7', text: 'Adds x.' });
  });

  it('marks a wait due once its time has passed', () => {
    expect(waitOf(null, 'x', null, AT)).toBeNull();
    expect(waitOf('person', 'kimi-dev replies', PAST, AT)).toEqual({
      on: 'person',
      for: 'kimi-dev replies',
      until: PAST,
      due: false,
    });
    expect(waitOf('pr', null, AT, PAST)?.due).toBe(true);
  });

  it('keeps successful mailbox reads on either side of a failed search', async () => {
    expect(
      mbxIntentFromSearch(
        JSON.stringify([
          { id: 'm1', from: 'a', subject: 'old', created_at: '2026-12-16T01:00:00Z' },
          { id: 'm2', from: 'b', subject: 'T1 rebased', created_at: '2026-12-16T02:00:00Z' },
        ]),
      ),
    ).toEqual({ source: 'mbx', at: '2026-12-16T02:00:00.000Z', text: 'b: T1 rebased', ref: 'm2' });
    const calls: string[] = [];
    const read = await readMbxIntents(['T1', 'T2', 'T3'], async (id) => {
      calls.push(id);
      if (id === 'T2') throw new Error('no current identity lease');
      return { source: 'mbx', at: AT, text: id, ref: null };
    });
    expect(calls).toEqual(['T1', 'T2', 'T3']);
    expect([...read.byTask.keys()]).toEqual(['T1', 'T3']);
    expect(read.warning).toBe('mbx threads: not read (no current identity lease)');
  });
});

it('starts ten searches together and stops waiting for only the stalled one', async () => {
  vi.useFakeTimers();
  try {
    const ids = Array.from({ length: 11 }, (_, i) => `T${i}`);
    const reader = vi.fn(async (id: string) => {
      if (id === 'T1') return new Promise<never>(() => {});
      return { source: 'mbx' as const, at: AT, text: id, ref: null };
    });
    const pending = readMbxIntents(ids, reader);
    expect(reader.mock.calls.flat()).toEqual(ids.slice(0, 10));
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;
    expect(result.warning).toContain('deadline exceeded');
    expect([...result.byTask.keys()]).toEqual(ids.slice(0, 10).filter((id) => id !== 'T1'));
  } finally {
    vi.useRealTimers();
  }
});

let root: string;

/** A session row in one harness. */
function session(id: string, agent: string, provider: string, status: Session['status']): Session {
  return {
    id,
    name: id,
    status,
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: AT,
    agentIdentifier: agent,
    providerId: provider,
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
  } as Session;
}

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  root = await mkdtemp(join(tmpdir(), 'cleo-t14997-'));
  await mkdir(join(root, '.cleo', 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(root, '.cleo', 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
});

afterEach(async () => {
  vi.unstubAllEnvs();
  const { closeAllDatabases } = await import('../../store/sqlite.js');
  await closeAllDatabases().catch(() => undefined);
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
});

describe('project mail on first resume (T14983)', () => {
  const counts = { deliveries: 4, messages: 3, urgent: 1, unknownScope: 2, digestCovered: null };
  const options = { prs: false, gitPage: false, limit: 1 };
  beforeEach(() => {
    for (const source of TERMINAL_KEY_SOURCES) {
      if (source.kind === 'provider') vi.stubEnv(source.envVar, undefined);
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scopes backlog to the calling conversation and never retries a refused lease unscoped', async () => {
    const project = await realpath(root);
    const run = vi.fn<mbx.MbxRunner>().mockResolvedValue({
      exitCode: 1,
      missing: false,
      stdout: '',
      stderr: 'IDENTITY_NO_CALLER_LEASE',
    });
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    vi.stubEnv('CODEX_THREAD_ID', 'current-thread');
    vi.stubEnv('CLEO_AGENT_ID', 'other-name');
    // The runner may be a child of a different provider.
    const terminal = await import('../terminal-identity.js');
    const resolve = terminal.resolveTerminalKeys;
    vi.spyOn(terminal, 'resolveTerminalKeys').mockImplementation(() =>
      resolve({ cwd: null, ppid: 0, env: { CODEX_THREAD_ID: process.env['CODEX_THREAD_ID'] } }),
    );
    const { readResumeMail } = await import('../resume-mail.js');
    const mail = await readResumeMail(root);
    expect(run).toHaveBeenCalledWith(
      [
        'inbox',
        '--backlog',
        '--json',
        '--project',
        project,
        '--cli',
        'codex',
        '--session',
        'current-thread',
      ],
      { timeoutMs: 1500 },
    );
    expect(mail.backlog).toEqual({ state: 'unknown', reason: 'unbound' });
    expect(JSON.stringify(mail)).not.toContain('current-thread');
    vi.stubEnv('CODEX_THREAD_ID', '--as');
    expect((await readResumeMail(root)).backlog.state).toBe('unknown');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('returns only project counts and the same catch-up order in a new reader', async () => {
    const project = await realpath(root);
    const run = vi.fn<mbx.MbxRunner>().mockResolvedValue({
      exitCode: 0,
      missing: false,
      stdout: JSON.stringify({ project, ...counts, body: 'private' }),
      stderr: '',
    });
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const accessor = await getTaskAccessor(root);
    for (const id of ['T100', 'T101']) {
      await accessor.upsertSingleTask({
        id,
        title: id,
        description: id,
        status: 'pending',
        priority: 'medium',
        createdAt: AT,
      });
    }
    const board = await computeResumeBoard(root, options);
    expect(board.mail?.backlog).toEqual({ state: 'available', ...counts, lead: null });
    expect(board.mail?.order).toEqual([
      'identity and lead',
      'focus, claims and PRs',
      'decisions and docs',
      'digest',
      'open threads',
      'receipts',
      'handoff',
    ]);
    expect(board.mail?.cli).toContain('lead context --no-cleo');
    expect(board.mail?.mcp).toContain(
      'mbx_project {"view":"context"} if listed, else {"view":"office"} for held leads',
    );
    expect(JSON.stringify(board.mail)).not.toContain('private');
    expect(run).toHaveBeenCalledWith(['inbox', '--backlog', '--json', '--project', project], {
      timeoutMs: 1500,
    });
    const cursor = board.tasks.coverage.nextCursor;
    expect(cursor).toBeTruthy();
    expect((await computeResumeBoard(root, { ...options, cursor: cursor! })).mail).toBeUndefined();
    const gitCursor = Buffer.from('1refs/heads/main').toString('base64url');
    expect((await computeResumeBoard(root, { prs: false, gitCursor })).mail).toBeUndefined();
    expect((await computeResumeBoard(root, { ...options, mbx: false })).mail).toBeUndefined();
    expect(run.mock.calls.filter(([args]) => args.includes('--backlog'))).toHaveLength(1);
    const fit = await computeFittedResumeBoard(root, { ...options, limit: 2 }, 128);
    expect(fit.withinBudget).toBe(false);
    expect(run.mock.calls.filter(([args]) => args.includes('--backlog'))).toHaveLength(2);
    vi.stubEnv('CLEO_AGENT_ID', 'new-reader');
    expect((await computeResumeBoard(root, options)).mail).toEqual(board.mail);
  });

  it('shows the current lead private counts once and drops them immediately after replacement', async () => {
    const project = await realpath(root);
    const lead = {
      officeUnread: 12,
      forwardedUnread: 3,
      stranded: 2,
      strandedUrgent: 1,
      unknownHolder: 1,
    };
    const run = vi.fn<mbx.MbxRunner>();
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const read = async (fields: object) => {
      run.mockResolvedValue({
        exitCode: 0,
        missing: false,
        stdout: JSON.stringify({ project, ...counts, ...fields }),
        stderr: '',
      });
      return (await computeResumeBoard(root, options)).mail?.backlog;
    };
    expect(await read({ digestCovered: 2, lead: { ...lead, mailbox: 'private' } })).toEqual({
      state: 'available',
      ...counts,
      digestCovered: 2,
      lead,
    });
    expect(await read({})).toEqual({ state: 'available', ...counts, lead: null });
    expect(await read({ digestCovered: 0 })).toEqual({
      state: 'available',
      ...counts,
      digestCovered: 0,
      lead: null,
    });
    expect(run.mock.calls.filter(([args]) => args.includes('--backlog'))).toHaveLength(3);
    for (const fields of [
      { lead },
      { digestCovered: 0, lead: { ...lead, officeUnread: -1 } },
      { digestCovered: 0, lead: { ...lead, forwardedUnread: 0.5 } },
      { digestCovered: 0, lead: { ...lead, stranded: 0 } },
      { digestCovered: 0, lead: { ...lead, strandedUrgent: 2 } },
      { digestCovered: 0, urgent: 4, lead },
      { digestCovered: 0, lead: { ...lead, unknownHolder: 3 } },
      { digestCovered: 0, lead: { ...lead, unknownHolder: undefined } },
    ]) {
      expect(await read(fields)).toEqual({ state: 'unknown', reason: 'invalid' });
    }
  });

  it('keeps unknown, unsupported and foreign counts distinct from an empty project', async () => {
    const project = await realpath(root);
    const run = vi.fn<mbx.MbxRunner>();
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const reply = { exitCode: 0, missing: false, stdout: '', stderr: 'private' };
    for (const [reason, result] of [
      ['unavailable', { ...reply, missing: true }],
      ['timeout', { ...reply, exitCode: null }],
      ['unavailable', { ...reply, exitCode: 1 }],
      [
        'project-mismatch',
        { ...reply, stdout: JSON.stringify({ project: project + '-foreign', ...counts }) },
      ],
      ['invalid', { ...reply, stdout: '[]' }],
      ['invalid', { ...reply, stdout: 'bad JSON' }],
      ...[{ messages: 5 }, { urgent: -1 }, { digestCovered: 7 }, { unknownScope: 0.5 }].map(
        (change) =>
          [
            'invalid',
            { ...reply, stdout: JSON.stringify({ project, ...counts, ...change }) },
          ] as const,
      ),
    ] as const) {
      run.mockResolvedValue(result);
      const board = await computeResumeBoard(root, options);
      expect(board.mail?.backlog).toEqual({ state: 'unknown', reason });
      expect(board.mail?.mcp).toBe('mbx_whoami then mbx_project {"view":"office"} for held leads');
      expect(JSON.stringify(board.mail)).not.toContain('private');
    }
    run.mockResolvedValue({
      ...reply,
      stdout: JSON.stringify({
        project,
        deliveries: 0,
        messages: 0,
        urgent: 0,
        unknownScope: 0,
        digestCovered: 0,
      }),
    });
    expect((await computeResumeBoard(root, options)).mail?.backlog).toMatchObject({
      state: 'available',
      deliveries: 0,
      digestCovered: 0,
    });
  });
});

describe('project task search on resume (T15267)', () => {
  const message = {
    id: '01MA8TXKMD2FHB58SV8ABYAGJ4',
    ts: '2026-12-20T04:21:22.189Z',
    from: 'peer@host',
    subject: 'ready\nfor review',
  };
  const batch = (results: object[]) => JSON.stringify({ schema: 'mbx.task-search/v1', results });
  const ok = (stdout: string) => ({ missing: false, exitCode: 0, stdout, stderr: '' });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('does not start a legacy fallback once the board deadline passes (T16001)', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const run = vi.fn<mbx.MbxRunner>().mockImplementation(async () => {
      now.mockReturnValue(1200);
      return { ...ok(''), exitCode: 2, stderr: "Unknown option '--tasks'" };
    });
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const page = await readMbxIntents(['T123'], undefined, root, 1200);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1]).toEqual({ timeoutMs: 200 });
    expect(page.unavailable).toBe(true);
    expect(page.warning).toMatch(/agentmbx search timed out/);
  });

  it('uses one scoped call, pairs only matching tasks and rechecks every lease', async () => {
    const tasks = Array.from({ length: 11 }, (_, i) => 'T' + (100 + i));
    const results = tasks
      .slice(0, 10)
      .map((task, i) => ({ task, message: i === 2 ? message : null }));
    const run = vi
      .fn<mbx.MbxRunner>()
      .mockResolvedValueOnce(ok(batch(results)))
      .mockResolvedValueOnce(
        ok(
          batch(
            results.map((r) =>
              r.message ? { ...r, message: { ...message, subject: 'changed' } } : r,
            ),
          ),
        ),
      )
      .mockResolvedValueOnce({
        ...ok(''),
        exitCode: 1,
        stderr: 'agentmbx: no current identity lease belongs to this caller.',
      });
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const read = () => readMbxIntents(tasks, undefined, root);
    const first = await read();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([
      'search',
      '--tasks',
      tasks.slice(0, 10).join(','),
      '--project',
      root,
      '--json',
    ]);
    expect(first.warning).toBeNull();
    expect([...first.byTask]).toEqual([
      [
        'T102',
        { source: 'mbx', at: message.ts, text: 'peer@host: ready for review', ref: message.id },
      ],
    ]);
    expect((await read()).byTask.get('T102')?.text).toBe('peer@host: changed');
    const refused = await read();
    expect(refused.byTask.size).toBe(0);
    expect(refused.warning).toMatch(/lease/);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('parses legacy text only after an unsupported batch and names the scope limitation', async () => {
    const run = vi
      .fn<mbx.MbxRunner>()
      .mockResolvedValueOnce({ ...ok(''), exitCode: 2, stderr: "Unknown option '--tasks'" })
      .mockResolvedValueOnce(
        ok(
          [
            '01MA8TXKMD2FHB58SV8ABYAGJ3  2026-12-19T04:21Z  peer@host → me@host  [message]  Old',
            '01MA8TXKMD2FHB58SV8ABYAGJ4  2026-12-20T04:21Z  peer@host on behalf of lead → me@host  [reply, needs reply]  Ready for review',
          ].join('\n'),
        ),
      )
      .mockResolvedValueOnce(ok('malformed summary'));
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    const result = await readMbxIntents(['T123', 'T124'], undefined, root);
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ['search', '--tasks', 'T123,T124', '--project', root, '--json'],
      ['search', 'T123', '--project', root, '--json'],
      ['search', 'T124', '--project', root, '--json'],
    ]);
    expect([...result.byTask]).toEqual([
      [
        'T123',
        {
          source: 'mbx',
          at: '2026-12-20T04:21:00.000Z',
          text: 'peer@host: Ready for review',
          ref: message.id,
        },
      ],
    ]);
    expect(result.warning).toContain('cannot verify project scope');
    run.mockClear();
    run
      .mockResolvedValueOnce({ ...ok(''), exitCode: 2, stderr: "Unknown option '--tasks'" })
      .mockResolvedValueOnce({ ...ok(''), exitCode: 1, stderr: 'no current identity lease' });
    const revoked = await readMbxIntents(['T123', 'T124'], undefined, root);
    expect(revoked.byTask.size).toBe(0);
    expect(revoked.warning).toContain('lease');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      1,
      'agentmbx: no current identity lease belongs to this caller.',
      /lease.*agentmbx identity list/i,
    ],
    [5, '{"error":{"code":"STORE_BUSY","retryable":true}}', /busy.*retry/i],
    [6, 'OWNER_GRANT_SCOPE', /owner grant.*provider session/i],
    [1, 'unrelated failure', /exited 1/i],
  ] as const)('gives actionable recovery on exit %s without echoing stderr', async (exitCode, stderr, fix) => {
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
      ...ok(''),
      exitCode,
      stderr: stderr + ' private-detail',
    }));
    const result = await readMbxIntents(['T100'], undefined, root);
    expect(result.byTask.size).toBe(0);
    expect(result.warning).toMatch(fix);
    expect(result.warning).not.toContain('private-detail');
  });

  // Captured from AgentMBX #499 on 2026-12-20. Remap task IDs and redact
  // message IDs, subjects and senders, retaining timestamps, repeats and nulls.
  it.skipIf(process.platform === 'win32')(
    'replays a ten-task capture through the real runner and rejects damaged pages',
    async () => {
      const capture = await readFile(
        new URL('./fixtures/task-search-v1.json', import.meta.url),
        'utf8',
      );
      const tasks = Array.from({ length: 10 }, (_, i) => 'T' + (100 + i));
      const bin = join(root, 'agentmbx-fixture');
      await writeFile(
        bin,
        `#!/usr/bin/env node
const expected=['search','--tasks',${JSON.stringify(tasks.join(','))},'--project',${JSON.stringify(root)},'--json'];
if(JSON.stringify(process.argv.slice(2))!==JSON.stringify(expected)) process.exit(2);
process.stdout.write(process.env.MBX_TEST_PAGE);
`,
        { mode: 0o700 },
      );
      vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
      vi.stubEnv('MBX_TEST_PAGE', capture);
      const read = () => readMbxIntents(tasks, undefined, root);
      const page = await read();
      expect(page.warning).toBeNull();
      expect([...page.byTask.keys()]).toEqual(tasks.slice(0, 9));
      expect(page.byTask.get('T100')).toMatchObject({
        ref: '01MA8000000000000000000001',
        text: 'peer@host: Review follow-up 1',
      });
      for (const broken of [
        capture.slice(0, -3),
        JSON.stringify({ schema: JSON.parse(capture).schema }),
      ]) {
        vi.stubEnv('MBX_TEST_PAGE', broken);
        const rejected = await read();
        expect(rejected.byTask.size).toBe(0);
        expect(rejected.warning).toMatch(/invalid mbx.task-search/);
      }
    },
  );

  it('distinguishes no mentions from incomplete, malformed and legacy replies', async () => {
    const hit = { task: 'T123', message };
    const run = vi.fn<mbx.MbxRunner>();
    vi.spyOn(mbx, 'runnerOf').mockReturnValue(run);
    expect((await readMbxIntents([], undefined, root)).warning).toBeNull();
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(ok(batch([{ task: 'T123', message: null }])));
    expect((await readMbxIntents(['T123'], undefined, root)).warning).toBeNull();
    for (const payload of [
      'legacy summary line',
      '[]',
      batch([]),
      batch([hit, hit]),
      batch([{ ...hit, task: 'T999' }]),
      batch([{ ...hit, message: { ...message, ts: 'bad' } }]),
      batch([{ ...hit, message: { ...message, id: '' } }]),
      batch([{ task: 'T123' }]),
    ]) {
      run.mockResolvedValueOnce(ok(payload));
      const read = await readMbxIntents(['T123'], undefined, root);
      expect(read.byTask.size).toBe(0);
      expect(read.warning).toMatch(/mbx threads:.*task-search/);
    }
    for (const failure of [
      { missing: true, exitCode: null },
      { missing: false, exitCode: null },
    ]) {
      run.mockResolvedValueOnce({ ...ok(''), ...failure });
      const read = await readMbxIntents(['T123'], undefined, root);
      expect(read.byTask.size).toBe(0);
      expect(read.warning).toMatch(/mbx threads:.*(unavailable|time|upgrade)/i);
    }
  });
});

describe('a fresh session resumes an in-flight PR train with no handoff (T14997)', () => {
  it('shows intent, wait and decisions written by a crashed worker in another harness', async () => {
    const accessor = await getTaskAccessor(root);
    // Harness A (claude) worked T9101 and T9102, then crashed: no session end, no note, no doc.
    await accessor.upsertSingleSession(
      session('ses_claude', 'claude-worker', 'claude-code', 'active'),
    );
    for (const id of ['T9101', 'T9102'])
      await accessor.upsertSingleTask({
        id,
        title: `Train ${id}`,
        description: '',
        status: 'pending',
        priority: 'high',
        type: 'task',
        parentId: null,
        position: Number(id.slice(1)),
        positionVersion: 0,
        size: 'small',
        createdAt: AT,
        updatedAt: AT,
      } as Task);
    const db = getNativeTasksDb(root);
    if (!db) throw new Error('no store');
    db.prepare(
      `UPDATE tasks_tasks SET status = 'active', claimed_by_session = 'ses_claude',
         claimed_by_agent = 'claude-worker', claimed_at = ?, lease_expires_at = ? WHERE id IN ('T9101', 'T9102')`,
    ).run(AT, PAST);

    // What harness A wrote during normal work.
    expect(
      (await taskUpdate(root, 'T9101', { notes: 'rebased on main; rerun CI on #501 next' }))
        .success,
    ).toBe(true);
    expect(
      (
        await taskUpdate(root, 'T9102', {
          waitingOn: 'pr',
          waitingFor: '#501 merged',
          waitingUntil: '2026-12-01T06:00:00Z',
        })
      ).success,
    ).toBe(true);
    await storeDecision(root, {
      type: 'process',
      decision: 'do not merge #502 until #501 lands',
      rationale: 'both touch the same migration',
      confidence: 'high',
      contextTaskId: 'T9102',
    });
    await linkTaskPr(
      root,
      { taskId: 'T9101', prNumber: 501 },
      { readPr: async () => ({ headSha: 'c'.repeat(40), state: 'OPEN', ciState: 'pending' }) },
      { CLEO_AGENT_ID: 'claude-worker' },
    );
    const queue: ResumeMergeQueue = {
      available: true,
      prs: [
        {
          number: 501,
          headSha: 'c'.repeat(40),
          review: 'ready',
          action: 'wait',
          reason: 'CI',
          tasks: ['T9101'],
        },
        {
          number: 502,
          headSha: 'd'.repeat(40),
          review: 'ready',
          action: 'wait',
          reason: 'after #501',
          tasks: ['T9102'],
        },
      ],
    };
    const bodies = new Map([
      [501, '## Summary\nMoves the importer onto the new store.\n\nCloses: T9101 AC1'],
      [502, 'Retires the old importer once #501 lands.\nCloses: T9102 AC1'],
    ]);

    // Harness B (codex), fresh: knows only the project path.
    vi.stubEnv('CLEO_AGENT_ID', 'codex-lead');
    const board = await computeResumeBoard(root, {
      readMergeQueue: async () => ({ queue, bodies }),
      mbx: false,
    });
    const byId = new Map(board.tasks.items.map((item) => [item.id, item]));
    const t1 = byId.get('T9101');
    const t2 = byId.get('T9102');

    // Both are paused (lease lapsed): respawnable, with what to do next.
    expect(t1?.stateClass).toBe('paused');
    expect(t1?.intent?.latest).toMatchObject({
      source: 'note',
      text: 'rebased on main; rerun CI on #501 next',
    });
    expect(t1?.intent?.sources.map((s) => s.source)).toEqual(
      expect.arrayContaining(['note', 'pr']),
    );
    expect(t1?.intent?.sources.find((s) => s.source === 'pr')).toMatchObject({
      ref: '#501',
      text: 'Moves the importer onto the new store.',
    });
    expect(t1?.linkedPrs.map((pr) => pr.prNumber)).toEqual([501]);

    // The external wait is task state with its trigger, due once its time passed.
    expect(t2?.waitingOn).toBe('pr');
    expect(t2?.wait).toEqual({
      on: 'pr',
      for: '#501 merged',
      until: '2026-12-01T06:00:00.000Z',
      due: true,
    });
    // The owner fence sits on the task it fences, with its reason.
    expect(t2?.decisions[0]).toMatchObject({
      decision: 'do not merge #502 until #501 lands',
      rationale: 'both touch the same migration',
    });
    expect(t2?.intent?.sources.map((s) => s.source)).toEqual(
      expect.arrayContaining(['decision', 'pr']),
    );
    expect(board.respawn.map((r) => r.taskId).sort()).toEqual(['T9101', 'T9102']);
    // Nothing came from a handoff: no session ended, so continuity holds none.
    expect(board.continuity).toEqual([]);

    // The installed legacy CLI exited zero with plain text. Preserve PR and task evidence.
    const runner = vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
      missing: false,
      exitCode: 0,
      stdout: 'an old text summary',
      stderr: '',
    }));
    try {
      const degraded = await computeResumeBoard(root, {
        readMergeQueue: async () => ({ queue, bodies }),
      });
      expect(degraded.warnings.some((w) => w.includes('mbx.task-search/v1'))).toBe(true);
      expect(degraded.tasks.items.map((item) => [item.id, item.intent, item.linkedPrs])).toEqual(
        board.tasks.items.map((item) => [item.id, item.intent, item.linkedPrs]),
      );
    } finally {
      runner.mockRestore();
    }
  });

  it('refuses a wait trigger on a task that waits on nothing, and clears it with the wait', async () => {
    const accessor = await getTaskAccessor(root);
    await accessor.upsertSingleTask({
      id: 'T9201',
      title: 'Lone',
      description: '',
      status: 'pending',
      priority: 'medium',
      type: 'task',
      parentId: null,
      position: 1,
      positionVersion: 0,
      size: 'small',
      createdAt: AT,
      updatedAt: AT,
    } as Task);
    const refused = await taskUpdate(root, 'T9201', { waitingFor: 'someone' });
    expect(refused.success).toBe(false);
    expect((await taskUpdate(root, 'T9201', { waitingUntil: 'soon' })).success).toBe(false);
    expect(
      (await taskUpdate(root, 'T9201', { waitingOn: 'person', waitingFor: 'kimi-dev replies' }))
        .success,
    ).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('kimi-dev replies');
    // Moving the wait elsewhere drops the old trigger; the same value keeps it.
    expect(
      (await taskUpdate(root, 'T9201', { waitingUntil: '2026-12-20T00:00:00Z' })).success,
    ).toBe(true);
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'person' })).success).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('kimi-dev replies');
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'pr' })).success).toBe(true);
    const moved = await accessor.loadSingleTask('T9201');
    expect(moved?.waitingOn).toBe('pr');
    expect(moved?.waitingFor ?? null).toBeNull();
    expect(moved?.waitingUntil ?? null).toBeNull();
    expect(
      (await taskUpdate(root, 'T9201', { waitingOn: 'ci', waitingFor: 'main green' })).success,
    ).toBe(true);
    expect((await accessor.loadSingleTask('T9201'))?.waitingFor).toBe('main green');
    expect((await taskUpdate(root, 'T9201', { waitingOn: 'none' })).success).toBe(true);
    const cleared = await accessor.loadSingleTask('T9201');
    expect(cleared?.waitingOn ?? null).toBeNull();
    expect(cleared?.waitingFor ?? null).toBeNull();
  });

  it('batches known branch SHAs into one git show call and falls back when head is missing', async () => {
    const bounded = await import('../../git/bounded-git.js');
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const calls: string[][] = [];
    vi.spyOn(bounded, 'runBoundedGit').mockImplementation(async (args) => {
      calls.push([...args]);
      if (args[0] === 'show') {
        return {
          code: 0,
          stdout: [
            `${sha1}\x1faaaaaaa\x1f2026-12-16T10:00:00Z\x1ffix(T1): batched one`,
            `${sha2}\x1fbbbbbbb\x1f2026-12-16T11:00:00Z\x1ffix(T2): batched two`,
          ].join('\n'),
          stderr: '',
          timedOut: false,
          overflowed: false,
          spawnError: null,
        };
      }
      return {
        code: 0,
        stdout: 'ccccccc\x1f2026-12-16T12:00:00Z\x1ffix(T3): fallback',
        stderr: '',
        timedOut: false,
        overflowed: false,
        spawnError: null,
      };
    });
    const { commits, unavailable } = await readHeadCommits(root, [
      { id: 'T1', branch: { branch: 'task/T1', head: sha1, worktreePath: join(root, 'w1') } },
      { id: 'T2', branch: { branch: 'task/T2', head: sha2, worktreePath: join(root, 'w2') } },
      { id: 'T3', branch: { branch: 'task/T3', head: null, worktreePath: join(root, 'w3') } },
    ]);
    expect(unavailable).toBe(false);
    expect(calls.filter((c) => c[0] === 'show')).toHaveLength(1);
    expect(calls.filter((c) => c[0] === 'log')).toHaveLength(1);
    expect(commits.get('T1')?.subject).toBe('fix(T1): batched one');
    expect(commits.get('T2')?.subject).toBe('fix(T2): batched two');
    expect(commits.get('T3')?.subject).toBe('fix(T3): fallback');
  });

  it.skipIf(process.platform === 'win32')(
    'caches only static --tasks absence per binary while still rechecking leases live',
    async () => {
      const paths = await import('@cleocode/paths');
      const platform = paths.getCleoPlatformPaths();
      vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({ ...platform, cache: root });
      const logFile = join(root, 'mbx-calls.log');
      const bin = join(root, 'agentmbx-legacy');
      await writeFile(
        bin,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.includes('--tasks')) {
  process.stderr.write("agentmbx: Unknown option '--tasks'\\n");
  process.exit(2);
}
process.stderr.write('agentmbx: no current identity lease belongs to this caller.\\n');
process.exit(1);
`,
        { mode: 0o700 },
      );
      vi.stubEnv('CLEO_AGENTMBX_BIN', bin);
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');

      const first = await readMbxIntents(['T100'], undefined, root);
      expect(first.warning).toMatch(/lease/);
      const second = await readMbxIntents(['T100'], undefined, root);
      expect(second.warning).toMatch(/lease/);
      const logged = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((r) => JSON.parse(r) as string[]);
      // First call probes --tasks then live legacy search; second skips --tasks but still checks lease live.
      expect(logged).toEqual([
        ['search', '--tasks', 'T100', '--project', root, '--json'],
        ['search', 'T100', '--project', root, '--json'],
        ['search', 'T100', '--project', root, '--json'],
      ]);

      // Upgrading the binary invalidates the static capability cache immediately.
      const capture = JSON.stringify({
        schema: 'mbx.task-search/v1',
        results: [{ task: 'T100', message: null }],
      });
      await writeFile(
        bin,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(${JSON.stringify(capture)});
`,
        { mode: 0o700 },
      );
      const upgraded = await readMbxIntents(['T100'], undefined, root);
      expect(upgraded.warning).toBeNull();
      const afterUpgrade = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((r) => JSON.parse(r) as string[]);
      expect(afterUpgrade.at(-1)).toEqual([
        'search',
        '--tasks',
        'T100',
        '--project',
        root,
        '--json',
      ]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'hashes the resolveAgentMbxBin launcher so upgrading ~/.local/share/agentmbx/bin/agentmbx invalidates the cache',
    async () => {
      const paths = await import('@cleocode/paths');
      const platform = paths.getCleoPlatformPaths();
      vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({ ...platform, cache: root });

      const fakeHome = join(root, 'home');
      const launcherDir = join(fakeHome, '.local', 'share', 'agentmbx', 'bin');
      const pathDir = join(root, 'path-bin');
      await mkdir(launcherDir, { recursive: true });
      await mkdir(pathDir, { recursive: true });

      const launcher = join(launcherDir, 'agentmbx');
      const decoy = join(pathDir, 'agentmbx');
      const logFile = join(root, 'launcher-calls.log');

      // Decoy on PATH stays untouched across the upgrade to prove identity hashes the real launcher.
      await writeFile(decoy, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
      await writeFile(
        launcher,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv.includes('--tasks')) {
  process.stderr.write("agentmbx: Unknown option '--tasks'\\n");
  process.exit(2);
}
process.stderr.write('agentmbx: no current identity lease belongs to this caller.\\n');
process.exit(1);
`,
        { mode: 0o700 },
      );

      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('CLEO_AGENTMBX_BIN', '');
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
      vi.stubEnv('PATH', `${pathDir}:${process.env['PATH'] ?? ''}`);

      expect((await readMbxIntents(['T100'], undefined, root)).warning).toMatch(/lease/);
      expect((await readMbxIntents(['T100'], undefined, root)).warning).toMatch(/lease/);
      expect(
        (await readFile(logFile, 'utf8'))
          .trim()
          .split('\n')
          .map((r) => JSON.parse(r) as string[]),
      ).toEqual([
        ['search', '--tasks', 'T100', '--project', root, '--json'],
        ['search', 'T100', '--project', root, '--json'],
        ['search', 'T100', '--project', root, '--json'],
      ]);

      // Upgrade ONLY the ~/.local/share/agentmbx/bin/agentmbx launcher (decoy on PATH unchanged).
      const capture = JSON.stringify({
        schema: 'mbx.task-search/v1',
        results: [{ task: 'T100', message: null }],
      });
      await writeFile(
        launcher,
        `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(${JSON.stringify(capture)});
`,
        { mode: 0o700 },
      );
      const upgraded = await readMbxIntents(['T100'], undefined, root);
      expect(upgraded.warning).toBeNull();
      expect(
        (await readFile(logFile, 'utf8'))
          .trim()
          .split('\n')
          .map((r) => JSON.parse(r) as string[])
          .at(-1),
      ).toEqual(['search', '--tasks', 'T100', '--project', root, '--json']);
    },
  );
});
