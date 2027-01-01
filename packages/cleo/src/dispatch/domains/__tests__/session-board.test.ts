/**
 * Read-only project recovery over MCP. No process or lock probing in these
 * boundary tests. The real board and its cursors live in core's board suite.
 * @task T15277
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimCommand } from '../../../cli/commands/claim.js';
import { resumeCommand } from '../../../cli/commands/resume.js';
import { sessionCommand } from '../../../cli/commands/session.js';
import { resolveFieldContext, setFieldContext } from '../../../cli/field-context.js';
import { assertKnownFlags } from '../../../cli/lib/strict-args.js';
import { setProjectionOptOut } from '../../../cli/projection-context.js';
import * as cli from '../../adapters/cli.js';

const { output, cliError } = vi.hoisted(() => ({ output: vi.fn(), cliError: vi.fn() }));
vi.mock('../../../cli/renderers/index.js', () => ({ cliOutput: output, cliError }));

const read = vi.hoisted(() => vi.fn());
const leadRead = vi.hoisted(() => vi.fn());
const decisionPage = vi.hoisted(() => vi.fn());
const headPage = vi.hoisted(() => vi.fn());
const taskPage = vi.hoisted(() => vi.fn());
const crashRead = vi.hoisted(() => vi.fn());
const itemsRead = vi.hoisted(() => vi.fn());
const leadResume = vi.hoisted(() => vi.fn());
const unsaved = vi.hoisted(() => vi.fn());
const activeWorkers = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/adapters/orca-execution', () => ({
  OrcaExecutionBackend: class {
    activeWorkers = activeWorkers;
  },
}));
const epicRead = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/project-scope', async (original) => ({
  ...(await original<typeof import('@cleocode/core/project-scope')>()),
  getProjectRoot: () => '/local-project',
}));
vi.mock('@cleocode/core/sessions/resume-board.js', async (original) => ({
  ...(await original<typeof import('@cleocode/core/sessions/resume-board.js')>()),
  computeFittedResumeBoard: read,
  readResumeLead: leadRead,
  readLeadDecisionPage: decisionPage,
  readLeadHeadPage: headPage,
  readLeadTaskPage: taskPage,
  readLeadCheckpointRecovery: crashRead,
  computeLeadContinuity: leadResume,
  readResumeEpicPage: epicRead,
}));

vi.mock('@cleocode/core/sessions/lead-checkpoint.js', () => ({
  readLeadCheckpointItems: itemsRead,
  warnUnsavedWork: unsaved,
}));

import { SessionHandler } from '../session.js';

describe('session.board is a read-only project query (T15277)', () => {
  const handler = new SessionHandler();
  const fixture = {
    board: { tasks: { coverage: { limit: 5, nextCursor: 'more' } }, warnings: ['offline'] },
    budget: 24000,
    estimatedTokens: 4100,
    withinBudget: true,
    truncated: true,
  };
  beforeEach(() => {
    read.mockReset().mockResolvedValue(fixture);
    leadRead.mockReset().mockResolvedValue({ authority: 'evidence-only' });
    crashRead.mockReset().mockResolvedValue({ intent: { savedNextAction: 'Recover' }, mail: [] });
    leadResume.mockReset().mockResolvedValue(null);
    decisionPage.mockReset();
    unsaved.mockClear();
  });

  it('T15646 leads with the typed handoff on CLI and MCP and keeps the board behind a flag', async () => {
    const view = { savedNextAction: 'Merge #1', blockers: ['Hold'] };
    leadResume.mockResolvedValue(view);
    await runCommand(resumeCommand, { rawArgs: ['--no-prs'] });
    expect(output).toHaveBeenLastCalledWith(
      view,
      expect.objectContaining({ operation: 'resume.board' }),
    );
    // T15912: the bare read adopts, ends and claims nothing.
    expect(leadResume).toHaveBeenLastCalledWith('/local-project', { prs: false, mbx: true });
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(sessionCommand, { rawArgs: ['board', '--resume', '--no-prs'] });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ resume: true, prs: false });
      expect(await handler.query('board', params)).toMatchObject({ success: true, data: view });
      // MCP reads never reconcile.
      expect(leadResume).toHaveBeenLastCalledWith('/local-project', { prs: false, mbx: undefined });
    } finally {
      dispatch.mockRestore();
    }
    for (const bad of [{ limit: 1 }, { lead: true }, { state: 'ready' }, { compact: true }])
      expect((await handler.query('board', { resume: true, ...bad })).success).toBe(false);
    expect((await handler.query('board', { resume: 'yes' })).success).toBe(false);
    expect(read).not.toHaveBeenCalled();

    const calls = leadResume.mock.calls.length;
    for (const rawArgs of [
      ['--board'],
      ['--limit', '5'],
      ['--state', 'ready'],
      ['--git-cursor', 'more'],
      ['--no-git-page'],
    ])
      await runCommand(resumeCommand, { rawArgs });
    expect(read).toHaveBeenCalledTimes(5);
    expect(leadResume).toHaveBeenCalledTimes(calls);

    // Without a typed handoff both print the board.
    leadResume.mockResolvedValue(null);
    await runCommand(resumeCommand, { rawArgs: [] });
    expect(await handler.query('board', { resume: true })).toMatchObject({
      success: true,
      data: fixture.board,
    });
    expect(read).toHaveBeenCalledTimes(7);
  });

  it('T15646 sends every caller that needs board fields to --board', async () => {
    await runCommand(claimCommand, { rawArgs: ['adopt'] });
    expect(cliError).toHaveBeenLastCalledWith(
      expect.any(String),
      6,
      expect.objectContaining({ fix: expect.stringContaining('cleo resume --board') }),
    );
    process.exitCode = undefined;
    const packages = resolve(import.meta.dirname, '../../../../..');
    const lines = [
      'skills/skills/ct-task-executor/SKILL.md',
      'skills/skills/ct-orchestrator/SKILL.md',
      'adapters/orca-plugin/src/actions.ts',
    ].flatMap((path) => readFileSync(join(packages, path), 'utf8').split('\n'));
    // recovery.kept, orphan listings, the whole board and the Orca board button.
    const needsBoard = lines.filter(
      (line) =>
        /\bresume\b/.test(line) &&
        /recovery\.kept|lists the dead|lists the claim|shows per task|Whole board|\} resume/.test(
          line,
        ),
    );
    expect(needsBoard).toHaveLength(6);
    for (const line of needsBoard) expect(line).toContain('resume --board');
  });

  it('T14971 follows an epic cursor without replaying tasks or reconciling sessions', async () => {
    const cursor = 'epics.VDE.foo';
    const data = { epics: { coverage: { nextCursor: null }, items: [] } };
    epicRead.mockResolvedValue({ success: true, data });
    await runCommand(resumeCommand, { rawArgs: ['--cursor', cursor] });
    expect(output).toHaveBeenCalledWith(
      data,
      expect.objectContaining({ operation: 'resume.board' }),
    );
    expect(await handler.query('board', { cursor })).toMatchObject({ success: true, data });
    expect(epicRead).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    const error = { code: 'E_CURSOR_STALE', message: 'Changed', fix: 'Restart' };
    epicRead.mockResolvedValue({ success: false, error });
    await runCommand(resumeCommand, { rawArgs: ['--cursor', cursor] });
    expect(cliError).toHaveBeenCalledWith(error.message, 6, { name: error.code, fix: error.fix });
    expect(await handler.query('board', { cursor })).toMatchObject({ success: false, error });
    expect(read).not.toHaveBeenCalled();
  });

  it('starts at the current project with no user selector and never reconciles', async () => {
    expect(handler.getSupportedOperations().query).toContain('board');
    const result = await handler.query('board');
    expect(result).toMatchObject({
      success: true,
      data: { ...fixture.board, _budgetEnforcement: { budget: 24000, truncated: true } },
    });
    expect(read).toHaveBeenCalledWith(
      '/local-project',
      expect.objectContaining({ reconcile: false }),
    );
    expect((await handler.mutate('board', {})).success).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    output.mockReset();
    cliError.mockReset();
    setFieldContext(resolveFieldContext({}));
    setProjectionOptOut(false);
    process.exitCode = undefined;
  });

  it('T15592 shares the optional workers probe and cursor validation between CLI and MCP', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    activeWorkers.mockResolvedValue('orca-timeout');
    try {
      await handler.query('board', {});
      await handler.query('board', { lead: true });
      for (const extra of [
        { workers: 'true' },
        { lead: true },
        { state: 'blocked' },
        { compact: true },
        { jobs: true },
        { gitPage: true },
        { limit: 2 },
        { prs: true },
        { mbx: true },
        { cursor: 'other' },
      ]) {
        expect(await handler.query('board', { workers: true, ...extra })).toMatchObject({
          success: false,
          error: { code: 'E_VALIDATION' },
        });
      }
      expect(activeWorkers).not.toHaveBeenCalled();
      await runCommand(sessionCommand, { rawArgs: ['board', '--workers'] });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ workers: true });
      expect(await handler.query('board', params)).toMatchObject({
        success: true,
        data: { coverage: 'unavailable', gaps: ['orca-timeout'], workers: null },
      });
      expect(activeWorkers).toHaveBeenCalledExactlyOnceWith('/local-project');
      const cursor = 'workers.' + 'a'.repeat(43);
      await runCommand(sessionCommand, { rawArgs: ['board', '--workers', '--cursor', cursor] });
      const check = dispatch.mock.calls[1]![3];
      expect(check).toEqual({ workers: true, cursor });
      expect(await handler.query('board', check)).toMatchObject({
        success: false,
        error: { code: 'E_CURSOR_STALE' },
      });
      expect(activeWorkers).toHaveBeenCalledTimes(2);
    } finally {
      dispatch.mockRestore();
    }
  });

  it.each([
    'focus',
    'T4009',
    'D001,D002',
  ])('T16210 routes decisions.%s identically', async (scope) => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const cursor = `decisions.${scope}`;
    const page = { authority: 'evidence-only', count: 0, omitted: 0, items: [], nextCursor: null };
    try {
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--cursor', cursor] });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ lead: true, cursor });
      decisionPage.mockResolvedValueOnce(page).mockResolvedValueOnce(null);
      expect((await handler.query('board', params)).data).toEqual(page);
      expect(decisionPage).toHaveBeenCalledExactlyOnceWith('/local-project', cursor);
      expect((await handler.query('board', params)).success).toBe(false);
      expect(unsaved).not.toHaveBeenCalled();
      expect(leadRead).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T16646 routes a named task cursor from the CLI and MCP without resuming', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const cursor = 'flight.' + 'a'.repeat(43) + '.4';
    const page = {
      authority: 'evidence-only',
      items: [{ id: 'T7', state: 'ready' }],
      nextCursor: null,
    };
    try {
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--cursor', cursor] });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ lead: true, cursor });
      taskPage.mockResolvedValueOnce(page).mockResolvedValueOnce(null);
      expect((await handler.query('board', params)).data).toEqual(page);
      expect(taskPage).toHaveBeenCalledExactlyOnceWith('/local-project', cursor);
      expect((await handler.query('board', params)).success).toBe(false);
      expect(leadRead).not.toHaveBeenCalled();
      expect(leadResume).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15865 routes a PR cursor through CLI and MCP without resuming or consulting the seat', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const cursor = 'heads.0.' + 'a'.repeat(43);
    const page = {
      authority: 'evidence-only',
      openPrHeads: [{ number: 1, headRefOid: 'a'.repeat(40) }],
    };
    try {
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--cursor', cursor] });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ lead: true, cursor });
      headPage.mockResolvedValueOnce(page).mockResolvedValueOnce(null);
      const result = await handler.query('board', params);
      expect(result.success).toBe(true);
      expect(result.data).toEqual(page);
      expect(headPage).toHaveBeenCalledExactlyOnceWith('/local-project', cursor);
      expect(await handler.query('board', params)).toMatchObject({
        success: false,
        error: { code: 'E_CURSOR_STALE', fix: expect.stringContaining('board --lead --prs') },
      });
      expect((await handler.query('board', { ...params, prs: false })).success).toBe(false);
      expect(headPage).toHaveBeenCalledTimes(2);
      expect(unsaved).not.toHaveBeenCalled();
      expect(leadRead).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15426 keeps passive lead reads opt-in and routes CLI and MCP to the same operation', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--no-mbx'] });
      expect(dispatch.mock.calls[0]?.[3]).toEqual({ lead: true, mbx: false });
      expect(await handler.query('board', dispatch.mock.calls[0]![3])).toMatchObject({
        success: true,
        data: { authority: 'evidence-only' },
      });
      expect(leadRead).toHaveBeenCalledExactlyOnceWith(
        '/local-project',
        false,
        false,
        false,
        false,
      );
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--compact'] });
      const params = dispatch.mock.calls[1]![3];
      expect(params).toEqual({ lead: true, compact: true });
      expect(await handler.query('board', params)).toMatchObject({
        success: true,
        data: { authority: 'evidence-only' },
      });
      expect(leadRead).toHaveBeenLastCalledWith('/local-project', true, false, true, false);
      setFieldContext(resolveFieldContext({ field: '/data/roots' }));
      await runCommand(sessionCommand, { rawArgs: ['board', '--lead', '--compact'] });
      expect(dispatch.mock.calls[2]?.[3]).toEqual({ lead: true, compact: true });
      const cursor = 'lead.' + 'a'.repeat(43);
      setFieldContext(resolveFieldContext({ field: '/data/unchanged' }));
      await runCommand(sessionCommand, {
        rawArgs: ['board', '--lead', '--compact', '--cursor', cursor],
      });
      const recheck = dispatch.mock.calls[3]![3];
      expect(recheck).toEqual({ lead: true, compact: true, cursor });
      expect(await handler.query('board', recheck)).toMatchObject({
        error: { code: 'E_CURSOR_STALE', fix: expect.stringContaining('--compact') },
      });
      leadRead.mockResolvedValueOnce({ authority: 'evidence-only', recheckCursor: cursor });
      expect(await handler.query('board', recheck)).toMatchObject({
        success: true,
        data: { unchanged: true },
      });
      setFieldContext(resolveFieldContext({}));
      for (const bad of [
        { lead: 'yes' },
        { lead: true, jobs: true },
        { lead: true, cursor: 'next' },
        { lead: true, compact: true, jobs: true },
        { lead: true, compact: true, limit: 1 },
        { lead: true, compact: true, state: 'ready' },
        { lead: true, compact: true, gitPage: true },
      ]) {
        expect((await handler.query('board', bad)).success).toBe(false);
      }
      expect(read).not.toHaveBeenCalled();
      await handler.query('board', {});
      expect(leadRead).toHaveBeenCalledTimes(4);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15649 returns the full crash checkpoint through the shared CLI and MCP read', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(sessionCommand, {
        rawArgs: ['board', '--lead', '--crash-checkpoint'],
      });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ lead: true, crashCheckpoint: true });
      expect(await handler.query('board', params)).toMatchObject({
        success: true,
        data: { intent: { savedNextAction: 'Recover' }, mail: [] },
      });
      expect(crashRead).toHaveBeenCalledExactlyOnceWith('/local-project', false);
      await handler.query('board', { ...params, cursor: 'previous' });
      expect(crashRead).toHaveBeenLastCalledWith('/local-project', true);
      for (const section of ['tasks', 'workers']) {
        itemsRead.mockResolvedValueOnce({ section, total: 0, items: [] });
        expect(await handler.query('board', { ...params, cursor: section })).toMatchObject({
          success: true,
          data: { section },
        });
        expect(itemsRead).toHaveBeenLastCalledWith('/local-project', section);
      }
      expect((await handler.query('board', { ...params, cursor: 'other' })).success).toBe(false);
      expect(unsaved).toHaveBeenCalledTimes(2);
      expect(leadRead).not.toHaveBeenCalled();
      expect((await handler.query('board', { crashCheckpoint: true })).success).toBe(false);
      expect(
        (await handler.query('board', { lead: true, crashCheckpoint: true, compact: true }))
          .success,
      ).toBe(false);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15477 shares explicit live and offline PR checks across CLI and MCP, including stale recovery', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const cursor = 'lead.' + 'a'.repeat(43);
    try {
      for (const active of [true, false]) {
        const flag = active ? '--prs' : '--no-prs';
        const commands = sessionCommand.subCommands;
        if (
          !commands ||
          typeof commands !== 'object' ||
          !('board' in commands) ||
          typeof commands.board !== 'function'
        )
          throw new Error('Missing board command');
        const board = await commands.board();
        assertKnownFlags(['--lead', flag], board.args, 'session board');
        await runCommand(sessionCommand, {
          rawArgs: ['board', '--lead', '--no-mbx', flag, '--cursor', cursor],
        });
        const params = dispatch.mock.calls.at(-1)![3];
        expect(params).toEqual({ lead: true, mbx: false, prs: active, cursor });
        const prCheck = active ? { state: 'live', open: 0 } : { state: 'unchecked' };
        const cloud = 'Restore unverified. Last transfer 61m ago. Check cleo cloud status.';
        leadRead.mockResolvedValueOnce({
          recheckCursor: cursor,
          prCheck,
          cloud,
          roots: [{ note: 'PRIVATE' }],
        });
        const checked = await handler.query('board', params);
        expect(checked).toMatchObject({ success: true, data: { unchanged: true, prCheck, cloud } });
        expect(JSON.stringify(checked)).not.toContain('PRIVATE');
        expect(leadRead).toHaveBeenCalledWith('/local-project', false, active, false, false);
        leadRead.mockResolvedValueOnce({ recheckCursor: null });
        const stale = await handler.query('board', params);
        expect(stale).toMatchObject({ success: false, error: { code: 'E_CURSOR_STALE' } });
        if (active)
          expect(stale).toMatchObject({ error: { fix: expect.stringContaining('--prs') } });
      }
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15446 rechecks the same passive evidence over CLI and MCP without returning retained notes', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    const cursor = 'lead.' + 'a'.repeat(43);
    const incumbent = { state: 'skipped' };
    const leadTransfer = {
      authorized: false,
      reason: 'You cannot assume the lead role from this read. The incumbent is unconfirmed.',
    };
    const retained = {
      leadTransfer,
      authority: 'evidence-only',
      projectId: 'p',
      incumbent,
      recheckCursor: cursor,
      roots: [{ id: 'T1', note: 'PRIVATE' }],
    };
    leadRead.mockResolvedValue(retained);
    try {
      await runCommand(sessionCommand, {
        rawArgs: ['board', '--lead', '--no-mbx', '--cursor', cursor],
      });
      const params = dispatch.mock.calls[0]![3];
      expect(params).toEqual({ lead: true, mbx: false, cursor });
      const result = await handler.query('board', params);
      expect(result).toMatchObject({
        success: true,
        data: {
          unchanged: true,
          leadTransfer,
          authority: 'evidence-only',
          projectId: 'p',
          incumbent,
        },
      });
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
      expect(leadRead).toHaveBeenCalledExactlyOnceWith(
        '/local-project',
        false,
        false,
        false,
        false,
      );
      for (const recheckCursor of [null, 'lead.' + 'b'.repeat(43)]) {
        leadRead.mockResolvedValueOnce({ ...retained, recheckCursor });
        const stale = await handler.query('board', params);
        expect(stale).toMatchObject({
          success: false,
          error: { code: 'E_CURSOR_STALE', fix: expect.stringContaining('--lead --no-mbx') },
        });
        expect(JSON.stringify(stale)).not.toContain('PRIVATE');
        expect(JSON.stringify(stale)).not.toContain(cursor);
      }
      for (const malformed of ['next', 'lead.', 'lead.' + '!'.repeat(43), cursor + 'x']) {
        expect(await handler.query('board', { lead: true, cursor: malformed })).toMatchObject({
          success: false,
          error: { code: 'E_VALIDATION' },
        });
      }
      expect(leadRead).toHaveBeenCalledTimes(3);
      expect(read).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15419 routes passive CLI reads to the MCP query without invoking recovery', async () => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(sessionCommand, {
        rawArgs: [
          'board',
          '--no-prs',
          '--no-mbx',
          '--no-git-page',
          '--limit',
          '10',
          '--cursor',
          'next',
          '--state',
          'ready',
        ],
      });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        'query',
        'session',
        'board',
        { prs: false, mbx: false, gitPage: false, limit: 10, cursor: 'next', state: 'ready' },
        { command: 'session board', operation: 'session.board' },
      );
      expect(read).not.toHaveBeenCalled();
      const result = await handler.query('board', dispatch.mock.calls[0]![3]);
      expect(result.success).toBe(true);
      expect(read).toHaveBeenCalledExactlyOnceWith(
        '/local-project',
        expect.objectContaining({
          reconcile: false,
          prs: false,
          mbx: false,
          gitPage: false,
          limit: 10,
          cursor: 'next',
          state: 'ready',
        }),
      );
    } finally {
      dispatch.mockRestore();
    }
  });

  it.each([
    {
      rawArgs: ['board', '--git-cursor', 'more', '--compact'],
      params: { gitCursor: 'more', compact: true },
    },
    { rawArgs: ['board', '--jobs', '--cursor', 'next'], params: { jobs: true, cursor: 'next' } },
  ])('T15419 preserves passive options $params', async ({ rawArgs, params }) => {
    const dispatch = vi.spyOn(cli, 'dispatchFromCli').mockResolvedValue(undefined);
    try {
      await runCommand(sessionCommand, { rawArgs });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith('query', 'session', 'board', params, {
        command: 'session board',
        operation: 'session.board',
      });
    } finally {
      dispatch.mockRestore();
    }
  });

  it('T15336 preserves selectors and recovery mode on cursor restart without retrying', async () => {
    const { ResumeCursorStaleError } = await import('@cleocode/core/sessions/resume-board.js');
    const params = {
      state: 'blocked' as const,
      limit: 12,
      gitPage: false,
      prs: false,
      mbx: false,
      cursor: 'old',
      compact: true,
    };
    const error = new ResumeCursorStaleError(params);
    const fix =
      'Restart without the cursor. Run `cleo resume --state blocked --limit 12 --no-git-page --no-prs --no-mbx --compact` or call `cleo_session_board {"state":"blocked","limit":12,"gitPage":false,"prs":false,"mbx":false,"compact":true}`.';
    read.mockRejectedValue(error);
    await runCommand(resumeCommand, {
      rawArgs: [
        '--cursor',
        'old',
        '--state',
        'blocked',
        '--limit',
        '12',
        '--no-git-page',
        '--no-prs',
        '--no-mbx',
        '--compact',
      ],
    });
    expect(process.exitCode).toBe(6);
    expect(cliError).toHaveBeenCalledWith(error.message, 6, {
      name: 'E_CURSOR_STALE',
      fix,
    });
    expect(output).not.toHaveBeenCalled();
    expect(await handler.query('board', params)).toMatchObject({
      success: false,
      error: {
        code: 'E_CURSOR_STALE',
        message: error.message,
        fix: fix.replace('cleo resume ', 'cleo session board '),
      },
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('T15303 shares compact output across CLI and local MCP without changing recovery policy', async () => {
    const openBlockers = Array.from({ length: 92 }, (_, i) => `T${9000 + i}`);
    const note = 'Check the current deployment and review status. '.repeat(5);
    const handoff = { note, agent: 'lead', endedAt: '2026-01-02T00:00:00.000Z' };
    const projectHandoff = {
      openBlockers,
      workstreams: [{ openBlockers, sessionId: 's1', ...handoff }],
    };
    const board = {
      ...fixture.board,
      continuity: [{ id: 's1', ...handoff }],
      tasks: { ...fixture.board.tasks, items: [] },
      projectHandoff,
    };
    read.mockResolvedValue({ ...fixture, board });
    await runCommand(resumeCommand, { rawArgs: ['--compact'] });
    const compact = output.mock.calls[0]?.[0];
    expect(compact.projectHandoff.workstreams[0].note).toEqual({ $ref: '#/continuity/0/note' });
    expect(compact.continuity[0].note).toBe(note);
    expect(compact.projectHandoff.workstreams[0].openBlockers).toEqual({
      $ref: '#/projectHandoff/openBlockers',
    });
    expect(compact.projectHandoff.openBlockers).toEqual(openBlockers);
    expect(read).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ reconcile: true }),
    );
    const result = await handler.query('board', { compact: true });
    const budget = output.mock.calls[0]?.[1].extensions._budgetEnforcement;
    expect(result).toMatchObject({
      success: true,
      data: { ...compact, _budgetEnforcement: { estimatedTokens: budget.estimatedTokens } },
    });
    expect(budget.estimatedTokens).toBeLessThan(fixture.estimatedTokens);
    expect(read).toHaveBeenNthCalledWith(
      2,
      '/local-project',
      expect.objectContaining({ reconcile: false }),
    );
    expect(read).toHaveBeenCalledTimes(2);
    await runCommand(resumeCommand, { rawArgs: [] });
    expect(output.mock.calls[1]?.[0]).toEqual(board);
    expect(await handler.query('board', { compact: false })).toMatchObject({
      success: true,
      data: board,
    });
    for (const flags of [
      { field: '/data/projectHandoff/workstreams/0/openBlockers' },
      { field: '/data/projectHandoff/workstreams/0/note' },
      { fields: 'tasks' },
      { mvi: 'full' },
    ]) {
      setFieldContext(resolveFieldContext(flags));
      await runCommand(resumeCommand, { rawArgs: ['--compact'] });
      expect(output.mock.calls.at(-1)?.[0]).toEqual(board);
    }
    setFieldContext(resolveFieldContext({}));
    setProjectionOptOut(true);
    await runCommand(resumeCommand, { rawArgs: ['--compact'] });
    expect(output.mock.calls.at(-1)?.[0]).toEqual(board);
  });

  it.each([
    ['--board', true],
    ['--limit=5', true],
    ['--no-prs', false],
  ])('T15912: resume %s runs recovery: %s', async (flag, reconcile) => {
    leadResume.mockResolvedValue(null);
    await runCommand(resumeCommand, { rawArgs: [flag] });
    expect(read).toHaveBeenCalledExactlyOnceWith(
      '/local-project',
      expect.objectContaining({ reconcile }),
    );
  });

  it('T15303 rejects compact jobs on both transports before reading', async () => {
    await runCommand(resumeCommand, { rawArgs: ['--compact', '--jobs'] });
    expect(process.exitCode).toBe(6);
    expect(cliError).toHaveBeenCalledWith(
      expect.stringContaining('compact'),
      6,
      expect.objectContaining({ name: 'E_VALIDATION' }),
    );
    expect(await handler.query('board', { compact: true, jobs: true })).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('serves job details from the local store without a board read', async () => {
    const jobs = await import('@cleocode/core/sessions/resume-board.js');
    const page = {
      backgroundJobs: [],
      stale: 0,
      coverage: { total: 0, returned: 0, limit: 5, truncated: false, nextCursor: null },
    };
    const inspect = vi.spyOn(jobs, 'readResumeJobs').mockResolvedValueOnce(page);
    try {
      const result = await handler.query('board', { jobs: true, limit: 5 });
      expect(result).toMatchObject({ success: true, data: page });
      expect(inspect).toHaveBeenCalledWith('/local-project', expect.objectContaining({ limit: 5 }));
      expect(read).not.toHaveBeenCalled();
    } finally {
      inspect.mockRestore();
    }
  });

  it('keeps task and git pagination independent and forwards source controls', async () => {
    const params = {
      limit: 10,
      state: 'ready',
      cursor: 'tasks',
      gitCursor: 'git',
      prs: false,
      mbx: false,
    };
    expect((await handler.query('board', params)).success).toBe(true);
    expect(read).toHaveBeenCalledWith('/local-project', { ...params, reconcile: false });
  });

  it('skips the Git page on task continuation on both transports (T15329)', async () => {
    await runCommand(resumeCommand, { rawArgs: ['--cursor', 'next', '--no-git-page'] });
    const params = { cursor: 'next', gitPage: false };
    expect((await handler.query('board', params)).success).toBe(true);
    for (const [index, reconcile] of [true, false].entries()) {
      expect(read).toHaveBeenNthCalledWith(
        index + 1,
        expect.any(String),
        expect.objectContaining({ ...params, reconcile }),
      );
    }
    await runCommand(resumeCommand, { rawArgs: ['--no-git-page', '--git-cursor', 'git'] });
    expect(process.exitCode).toBe(6);
    process.exitCode = undefined;
    await runCommand(resumeCommand, { rawArgs: ['--jobs', '--git-page'] });
    expect(process.exitCode).toBe(6);
    expect(cliError).toHaveBeenLastCalledWith(
      expect.stringContaining('--git-page'),
      6,
      expect.objectContaining({ name: 'E_VALIDATION' }),
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ jobs: 'true' }, 'prs, mbx and jobs must be booleans'],
    [
      { jobs: true, state: 'ready' },
      'Job inspection accepts only limit, cursor and source opt-outs',
    ],
    [
      { jobs: true, gitCursor: 'git' },
      'Job inspection accepts only limit, cursor and source opt-outs',
    ],
    [{ jobs: true, prs: true }, 'Job inspection accepts only limit, cursor and source opt-outs'],
    [{ jobs: true, mbx: true }, 'Job inspection accepts only limit, cursor and source opt-outs'],
    [{ jobs: true, limit: 51 }, 'Job limit must be a whole number from 1 to 50'],
    ...[
      'invalid',
      Buffer.from('[0,1,2,"task","T17"]').toString('base64url'),
      Buffer.from('["jobs","x"]').toString('base64url') + '!!',
    ].map(
      (cursor) =>
        [{ jobs: true, cursor }, 'Pass coverage.nextCursor from a previous jobs page'] as const,
    ),
  ] as const)('reports the job-specific validation failure for %j', async (params, message) => {
    expect(await handler.query('board', params)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION', message },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'unknown' },
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { cursor: 3 },
    { gitCursor: '' },
    { gitPage: 'false' },
    { gitCursor: 'git', gitPage: false },
    { jobs: true, gitPage: true },
    { mbx: 'true' },
    { compact: 'true' },
    { prs: null },
    { reconcile: true },
    { readMergeQueue: 42 },
    { projectRoot: '/another' },
    { '': true },
  ])('rejects invalid board options before reading %j', async (params) => {
    expect(await handler.query('board', params)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('does not report an over-budget page as a complete board', async () => {
    read.mockResolvedValueOnce({ ...fixture, withinBudget: false });
    expect(await handler.query('board')).toMatchObject({
      success: false,
      error: { code: 'E_MVI_BUDGET_EXCEEDED', exitCode: 6 },
    });
  });
});
