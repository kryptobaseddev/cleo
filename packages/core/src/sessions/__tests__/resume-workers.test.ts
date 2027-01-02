import { hash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type OrcaActiveWorkerFailure,
  orcaActiveWorkerPageSchema,
} from '@cleocode/contracts/orca-execution.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readResumeWorkers } from '../resume-workers.js';

const localRuns = vi.hoisted(() => vi.fn());
vi.mock('../resume-governed.js', () => ({ readGovernedRuns: localRuns }));
const records = vi.hoisted(() => vi.fn());
const worktrees = vi.hoisted(() => vi.fn());
vi.mock('../resume-git.js', () => ({
  readResumeCheckouts: async (root: string) => ({ checkouts: worktrees(root) }),
}));
const identity = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/paths', () => ({ readDeclaredProjectIdentity: identity }));
vi.mock('../../orchestrate/worker-records.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestrate/worker-records.js')>()),
  listWorkerRecords: records,
  isCurrentOrcaWorker: (record: { retiredAt?: string }) => !record.retiredAt,
}));

const root = '/work/project';
function row(id = 'ctx_one', path = root, provider: string | null = 'claude') {
  const keys = { dispatchId: id, taskId: id.replace('ctx_', 'task_'), runId: 'run_one' };
  return {
    ...keys,
    terminalState: 'active',
    workerState: 'ready',
    dispatchStatus: 'dispatched',
    title: 'Cleo T666 private instructions',
    agentTerminalHandle: 'private-terminal',
    projection: {
      ...keys,
      host: { kind: 'local' },
      workspace: { kind: 'folder_or_worktree', id: 'folder::' + path },
      provider: provider === null ? null : { id: provider, model: 'private-model' },
      stage: {
        worker: 'ready',
        dispatch: 'dispatched',
        detail: 'input_accepted',
        activity: 'unknown',
        backgroundWait: { commands: ['private-command'] },
      },
      outcome: 'in_progress',
      liveness: { verdict: 'unverifiable', reason: 'stale_status', observedAt: 1 },
    },
  };
}

function page(...workers: ReturnType<typeof row>[]) {
  return orcaActiveWorkerPageSchema.parse({
    ok: true,
    _meta: { runtimeId: 'local-1' },
    result: {
      scope: { source: 'all' },
      page: { hasMore: false, total: workers.length, nextCursor: null },
      workers,
    },
  });
}

function record(worktree = root, dispatchId = 'ctx_one', taskId = 'T123') {
  const { runId, taskId: orcaTaskId } = row(dispatchId);
  return {
    taskId,
    sessionId: 'session',
    provider: 'claude-code',
    instanceId: 'instance-' + taskId,
    agentId: 'agent-' + taskId,
    worktree,
    recordId: 'record',
    execution: {
      launch: {
        projectId: 'p1',
        projectRoot: root,
        taskId,
        harness: 'claude-code',
        instanceId: 'instance-' + taskId,
        agentId: 'agent-' + taskId,
        workerSessionId: 'session',
        worktreePath: worktree,
      },
      context: { runtimeId: 'local-1' },
      workspaceId: 'folder::' + worktree,
      dispatchId,
      runId,
      orcaTaskId,
    },
  };
}

async function read(snapshot: ReturnType<typeof page> | OrcaActiveWorkerFailure, cursor?: string) {
  return readResumeWorkers(root, async () => snapshot, cursor);
}

function cursorOf(result: Awaited<ReturnType<typeof read>>) {
  expect(result).toMatchObject({
    success: true,
    data: { coverage: 'complete', recheckCursor: expect.stringMatching(/^workers\./) },
  });
  if (!result.success) throw Error('Expected complete read');
  return (result.data as { recheckCursor: string }).recheckCursor;
}

describe('T15592 local active Orca evidence', () => {
  beforeEach(() => {
    localRuns.mockReset();
    records.mockReset().mockResolvedValue([]);
    worktrees.mockReset().mockReturnValue([{ path: root }]);
    identity.mockReset().mockReturnValue({ projectId: 'p1' });
  });

  it('T15760 shows local evidence through an Orca outage without claiming any dispatch absence', async () => {
    const summary = { active: 3, waiting: 0, historical: 0, unknown: 0, unregistered: 0 };
    const runs = ['T4424', 'T4506', null].map((taskId, i) => ({
      attempt: 'attempt-' + i,
      taskId,
      state: 'active',
    }));
    localRuns.mockResolvedValue({ summary, runs, reusable: true, digest: 'internal' });
    const result = await readResumeWorkers(root, async () => {
      throw Error('runtime unavailable');
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        coverage: 'unavailable',
        workers: null,
        reconciliation: null,
        recheckCursor: null,
        governed: { summary, runs },
      },
    });
    expect(JSON.stringify(result)).not.toContain('internal');
  });

  it('T15760 binds attempts even when worker counts do not change and rejects incomplete reads', async () => {
    const before = cursorOf(await read(page()));
    const observed = {
      summary: { active: 1 },
      runs: [{ taskId: 'T4424' }],
      reusable: true,
      digest: 'one',
    };
    localRuns.mockResolvedValue(observed);
    const cursor = cursorOf(await read(page()));
    expect(cursor).not.toBe(before);
    expect(await read(page(), cursor)).toMatchObject({ data: { unchanged: true } });
    localRuns.mockResolvedValue({ ...observed, digest: 'two' });
    expect(await read(page(), cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    localRuns.mockResolvedValue({ ...observed, reusable: false });
    expect(await read(page())).toMatchObject({
      data: { coverage: 'partial', gaps: ['governed-runs-unverified'], recheckCursor: null },
    });
    localRuns.mockResolvedValue(undefined);
    expect(await read(page(), cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
  });

  it('keeps stage, liveness and outcome separate, with no task guess or private data', async () => {
    const snapshot = page(
      row(),
      row('ctx_private', root + '-other'),
      row('ctx_private2', root + '/sub'),
    );
    const result = await read(snapshot);
    expect(result).toMatchObject({
      success: true,
      data: {
        authority: 'evidence-only',
        coverage: 'complete',
        workers: [
          {
            dispatchId: 'ctx_one',
            binding: 'unbound',
            orcaTaskId: 'task_one',
            process: 'ready',
            dispatch: 'dispatched',
            activity: 'unknown',
            detail: 'input_accepted',
            liveness: 'unverifiable',
            reason: 'stale_status',
            outcome: 'in_progress',
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|T666|taskId|\/work/);
    expect(records).toHaveBeenCalledExactlyOnceWith(root, expect.any(Function));
  });

  it('T16329 scopes workers without a provider and preserves uncertainty', async () => {
    const local = row('ctx_one', root, null);
    const result = await read(page(local, row('ctx_private', '/other', null)));
    expect(result).toMatchObject({
      data: {
        coverage: 'complete',
        workers: [
          {
            dispatchId: 'ctx_one',
            provider: 'unknown',
            binding: 'unbound',
            liveness: 'unverifiable',
          },
        ],
        reconciliation: { unverifiable: ['ctx_one'] },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await read(page(local, row()))).toMatchObject({
      data: { coverage: 'partial', workers: [{ binding: 'ambiguous' }] },
    });
  });

  it('T16329 rejects malformed providers and dispatch IDs even when the provider is unknown', async () => {
    const result = await read(
      page(row('ctx_one', root, 'bad provider'), row('bad id', root, null)),
    );
    expect(result).toMatchObject({
      data: { coverage: 'partial', gaps: ['invalid-or-duplicate-dispatch'], workers: [] },
    });
  });

  it('flags every unbound linked worktree and refuses a previously empty cursor', async () => {
    const cursor = cursorOf(await read(page()));
    const linked = Array.from({ length: 5 }, (_, i) => '/linked/worker-' + i);
    worktrees.mockReturnValue([{ path: root }, ...linked.map((path) => ({ path }))]);
    const snapshot = page(
      ...linked.map((path, i) => row('ctx_' + i, path)),
      row('private', '/other'),
    );
    const result = await read(snapshot);
    expect(result).toMatchObject({
      data: {
        coverage: 'complete',
        workers: linked.map((_, i) => ({ dispatchId: 'ctx_' + i, binding: 'unbound' })),
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|T666|taskId|\/linked/);
    expect(worktrees).toHaveBeenCalledExactlyOnceWith(root);
    expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    const retained = cursorOf(result);
    expect(await read(snapshot, retained)).toMatchObject({ data: { unchanged: true } });
    expect(await read(page(row('ctx_0', linked[0])), retained)).toMatchObject({
      error: { code: 'E_CURSOR_STALE' },
    });
    const changed = page(...linked.map((_, i) => row('ctx_' + i, linked[(i + 1) % linked.length])));
    expect(await read(changed, retained)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    worktrees.mockReturnValueOnce([{ path: '/parent' }, { path: '/other' }]);
    expect(await read(snapshot)).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['worktrees-unavailable'],
        workers: [],
        recheckCursor: null,
      },
    });
    worktrees.mockImplementationOnce(() => {
      throw Error('private error');
    });
    expect(await read(snapshot)).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['worktrees-unavailable'],
        workers: [],
        recheckCursor: null,
      },
    });
  });

  it('does not lose linked workers under symlinks or promote a nested project to its parent', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'cleo-orca-link-'));
    try {
      const actual = join(temp, 'main');
      const alias = join(temp, 'alias');
      const other = join(temp, 'work');
      await mkdir(join(actual, 'sub'), { recursive: true });
      await mkdir(other);
      await symlink(actual, alias, 'junction');
      worktrees.mockReturnValue([{ path: actual }, { path: other + '/' }]);
      const snapshot = page(row('ctx_linked', other));
      for (const directory of [alias, actual + '/']) {
        const result = await readResumeWorkers(directory, async () => snapshot);
        expect(result).toMatchObject({
          data: {
            coverage: 'complete',
            workers: [{ dispatchId: 'ctx_linked', binding: 'unbound' }],
          },
        });
        cursorOf(result);
      }
      expect(await readResumeWorkers(join(actual, 'sub'), async () => snapshot)).toMatchObject({
        data: {
          coverage: 'partial',
          gaps: ['worktrees-unavailable'],
          workers: [],
          recheckCursor: null,
        },
      });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('reports unreadable record IDs without losing verified peers', async () => {
    records.mockImplementationOnce(async (_root, gap) => {
      gap('agt_bad');
      return [record()];
    });
    expect(await read(page(row()))).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['unreadable-worker:agt_bad'],
        recheckCursor: null,
        workers: [{ binding: 'verified', taskId: 'T123' }],
      },
    });
  });

  it('attributes six pre-registration spawns and reconciles takeover by dispatch, never by workspace', async () => {
    const saved = Array.from({ length: 6 }, (_, i) => ({
      ...record('/linked/' + i, 'ctx_' + i, 'T10' + i),
      recordId: 'record-' + i,
    }));
    const live = saved.map(({ execution, worktree }, i) => {
      const worker = row(execution.dispatchId, worktree);
      if (i !== 1) worker.projection.liveness.verdict = 'live';
      return worker;
    });
    records.mockResolvedValue(saved);
    const initial = await read(page(...live));
    const cursor = cursorOf(initial);
    expect(initial).toMatchObject({
      data: {
        workers: saved.map(({ taskId, worktree, recordId, execution }) => ({
          dispatchId: execution.dispatchId,
          binding: 'verified',
          taskId,
          recordId,
          harness: 'claude-code',
          worktree,
          lastReport: null,
        })),
        reconciliation: { new: [], missing: [], unverifiable: ['ctx_1'] },
      },
    });
    worktrees.mockReturnValue([{ path: root }, { path: '/linked/5' }]);
    const newer = row('ctx_6', '/linked/5');
    newer.projection.liveness.verdict = 'live';
    const takeover = page(...live.slice(0, 5), newer, row('ctx_7'));
    expect(await read(takeover, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    const result = await read(takeover);
    expect(result).toMatchObject({
      data: {
        workers: expect.arrayContaining([
          expect.objectContaining({
            dispatchId: 'ctx_6',
            binding: 'unbound',
            bindingReason: 'missing-spawn-record',
          }),
        ]),
        reconciliation: {
          new: ['ctx_6', 'ctx_7'],
          missing: [
            { dispatchId: 'ctx_5', runId: 'run_one', taskId: 'T105', recordId: 'record-5' },
          ],
          unverifiable: ['ctx_1', 'ctx_7'],
        },
      },
    });
    takeover.result.page.hasMore = true;
    expect(await read(takeover)).toMatchObject({
      data: { coverage: 'partial', reconciliation: { missing: null }, recheckCursor: null },
    });
  });

  it('rechecks missing assignments and excludes retired and foreign, but not released, workers', async () => {
    const snapshot = page();
    const cursor = cursorOf(await read(snapshot));
    const foreign = record(root, 'ctx_foreign');
    foreign.execution.launch.projectId = 'other';
    const old = record(root, 'ctx_old');
    old.execution.context.runtimeId = 'prior-runtime';
    records.mockResolvedValue([
      record(),
      foreign,
      old,
      { ...record(root, 'ctx_retired'), retiredAt: 'then' },
      { ...record(root, 'ctx_released'), resourceRelease: { dispatchId: 'ctx_released' } },
    ]);
    expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    expect(await read(snapshot)).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['prior-runtime-unreleased'],
        recheckCursor: null,
        workers: [],
        reconciliation: {
          new: [],
          missing: [{ dispatchId: 'ctx_one', taskId: 'T123' }],
          finished: [{ dispatchId: 'ctx_released', status: 'released, no report' }],
          unverifiable: ['ctx_old'],
        },
      },
    });
  });

  it('never reuses a roster hiding an earlier runtime assignment, even after retirement', async () => {
    const old = record();
    old.execution.context.runtimeId = 'prior-runtime';
    const snapshot = page();
    const cursor = cursorOf(await read(snapshot));
    for (const saved of [old, { ...old, retiredAt: 'then' }]) {
      records.mockResolvedValue([saved]);
      expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
      expect(await read(snapshot)).toMatchObject({
        data: {
          coverage: 'partial',
          gaps: ['prior-runtime-unreleased'],
          reconciliation: { missing: [], unverifiable: ['ctx_one'] },
          recheckCursor: null,
        },
      });
    }
    const event = { ...old.execution, runtimeId: 'prior-runtime', outcome: 'succeeded' };
    records.mockResolvedValue([{ ...old, retiredAt: 'then', report: { event } }]);
    expect(cursorOf(await read(snapshot))).toBe(cursor);
  });

  it('rechecks the last report without exposing prose or borrowing another dispatch’s report', async () => {
    const snapshot = page(row());
    const saved = record();
    records.mockResolvedValue([saved]);
    const cursor = cursorOf(await read(snapshot));
    const report = {
      manifestId: 'manifest-1',
      ingestedAt: '2026-12-24T04:30:00Z',
      reportText: 'private-report',
      event: {
        dispatchId: 'ctx_one',
        runId: 'run_one',
        orcaTaskId: 'task_one',
        runtimeId: 'local-1',
        outcome: 'succeeded',
        reportPath: 'private-path',
        body: 'private-message',
      },
    };
    records.mockResolvedValue([{ ...saved, report }]);
    expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    const result = await read(snapshot);
    expect(result).toMatchObject({
      data: {
        workers: [
          {
            lastReport: {
              manifestId: report.manifestId,
              ingestedAt: report.ingestedAt,
              outcome: 'succeeded',
            },
          },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('private');
    report.event.dispatchId = 'other';
    expect(await read(snapshot)).toMatchObject({
      data: { gaps: ['report-mismatch'], workers: [{ lastReport: null }], recheckCursor: null },
    });
  });

  it.each([
    'live',
    'finished',
    'released',
  ])('rechecks report transport for a %s worker (T16013)', async (state) => {
    const snapshot = state === 'live' ? page(row()) : page();
    const saved = record();
    const { dispatchId, runId, orcaTaskId } = saved.execution;
    const runtimeId = saved.execution.context.runtimeId;
    const messageId = 'private-event';
    const at = '2026-12-24T04:30:00.000Z';
    const source = {
      ...saved,
      leadMailbox: 'private-lead',
      ...(state === 'released' && { resourceRelease: { dispatchId, releasedAt: at } }),
      report: {
        manifestId: 'manifest-1',
        ingestedAt: at,
        event: { dispatchId, runId, orcaTaskId, runtimeId, messageId, outcome: 'succeeded' },
      },
    };
    const pending = {
      key:
        'cleo-orca-report:' +
        hash('sha256', JSON.stringify([runtimeId, runId, dispatchId, messageId]), 'hex'),
      state: 'pending',
      mailbox: source.leadMailbox,
      messageId: null,
      deliveredAt: null,
      lastError: 'private reason',
    };
    const sent = {
      ...pending,
      state: 'delivered',
      messageId: 'private-mail',
      deliveredAt: at,
      lastError: null,
    };
    const check = async (mbxRelay: string) => {
      const result = await read(snapshot);
      const entries = [{ lastReport: { mbxRelay, outcome: 'succeeded' } }];
      expect(result).toMatchObject({
        data: state === 'live' ? { workers: entries } : { reconciliation: { finished: entries } },
      });
      expect(JSON.stringify(result)).not.toMatch(/private|cleo-orca-report:/);
      return result;
    };
    records.mockResolvedValue([source]);
    await check('unknown');
    records.mockResolvedValue([{ ...source, reportDelivery: pending }]);
    const cursor = cursorOf(await check('pending'));
    records.mockResolvedValue([{ ...source, reportDelivery: sent }]);
    expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    await check('accepted');
    for (const bad of [
      { key: 'other' },
      { mailbox: 'other' },
      { messageId: null },
      { deliveredAt: null },
    ]) {
      records.mockResolvedValue([{ ...source, reportDelivery: { ...sent, ...bad } }]);
      await check('unknown');
    }
    if (state === 'released') {
      records.mockResolvedValue([{ ...source, taskId: 'T999', reportDelivery: sent }]);
      expect(await check('unknown')).toMatchObject({
        data: { coverage: 'partial', recheckCursor: null },
      });
    }
  });

  it('reports a spawn whose start receipt was lost by record, never as absent or new', async () => {
    const lost = { ...record('/linked/lost', 'ctx_lost', 'T200'), recordId: 'record-lost' };
    Object.assign(lost.execution, { dispatchId: null, runId: null, orcaTaskId: null });
    const gone = { ...record(root, 'ctx_gone', 'T201'), recordId: 'record-gone' };
    const refused = { ...lost, recordId: 'record-refused' };
    refused.execution = Object.assign(
      { ...lost.execution },
      { startRefusal: 'agent_unconfigured' },
    );
    records.mockResolvedValue([lost, gone, refused]);
    worktrees.mockReturnValue([{ path: root }, { path: '/linked/lost' }]);
    const unverifiableRecords = [
      { recordId: 'record-lost', taskId: 'T200', reason: 'missing-dispatch-id' },
    ];
    // With no live dispatch, the saved assignment still appears.
    expect(await read(page())).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['missing-dispatch-id'],
        recheckCursor: null,
        reconciliation: {
          new: [],
          // The Orca inventory is complete, so another assignment's absence stays proven.
          missing: [{ dispatchId: 'ctx_gone' }],
          unverifiable: [],
          unverifiableRecords,
        },
      },
    });
    const live = [row('ctx_lost', '/linked/lost'), row('ctx_other')];
    for (const worker of live) worker.projection.liveness.verdict = 'live';
    expect(await read(page(...live))).toMatchObject({
      data: {
        coverage: 'partial',
        workers: [
          { dispatchId: 'ctx_lost', binding: 'unbound', bindingReason: 'possible-lost-start' },
          { dispatchId: 'ctx_other', binding: 'unbound', bindingReason: 'missing-spawn-record' },
        ],
        reconciliation: { new: ['ctx_other'], unverifiable: ['ctx_lost'], unverifiableRecords },
        recheckCursor: null,
      },
    });
  });

  it('shows an exited worker that reported as finished, with its last report', async () => {
    const event = {
      dispatchId: 'ctx_one',
      runId: 'run_one',
      orcaTaskId: 'task_one',
      runtimeId: 'local-1',
      outcome: 'succeeded',
      body: 'private-message',
    };
    const report = { manifestId: 'manifest-1', ingestedAt: '2026-12-24T04:30:00Z', event };
    records.mockResolvedValue([{ ...record(), report }, record(root, 'ctx_two', 'T124')]);
    const result = await read(page());
    expect(result).toMatchObject({
      data: {
        coverage: 'complete',
        reconciliation: {
          finished: [
            {
              dispatchId: 'ctx_one',
              taskId: 'T123',
              recordId: 'record',
              lastReport: {
                manifestId: 'manifest-1',
                ingestedAt: report.ingestedAt,
                outcome: 'succeeded',
              },
            },
          ],
          missing: [{ dispatchId: 'ctx_two' }],
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private');
    // Another dispatch's report never proves that this worker finished.
    event.dispatchId = 'other';
    expect(await read(page())).toMatchObject({
      data: {
        gaps: ['report-mismatch'],
        reconciliation: {
          finished: [],
          missing: [{ dispatchId: 'ctx_one' }, { dispatchId: 'ctx_two' }],
        },
        recheckCursor: null,
      },
    });
  });

  it('excludes an absent retired dispatch in the same runtime, never a listed one', async () => {
    records.mockResolvedValue([{ ...record(), retiredAt: 'then' }]);
    const cursor = cursorOf(await read(page()));
    expect(await read(page(row()), cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    expect(await read(page(row()))).toMatchObject({
      data: { reconciliation: { retired: ['ctx_one'] }, workers: [{ binding: 'retired' }] },
    });
  });

  function retryPair() {
    const previous = record(root, 'ctx_old');
    const current = record();
    const first = {
      ...previous,
      recordId: 'old',
      instanceId: 'first',
      retiredAt: 'then',
      execution: {
        ...previous.execution,
        launch: { ...previous.execution.launch, instanceId: 'first' },
        context: { runtimeId: 'old-runtime' },
        orcaTaskId: 'task_one',
        resourceState: 'stopped',
        state: 'failed',
        promptDigest: 'digest',
      },
    };
    const retry = {
      ...current,
      execution: {
        ...current.execution,
        retryOf: 'ctx_old',
        promptDigest: 'digest',
        startBinding: { retryOf: 'ctx_old', runId: 'run_one', orcaTaskId: 'task_one' },
      },
    };
    return { first, retry, previous };
  }

  it('reviews a settled retry only with matching release and report, never crediting the predecessor', async () => {
    const { first, retry } = retryPair();
    const receipt = 'private-receipt';
    const releasedAt = '2026-12-24T00:00:00.000Z';
    const { dispatchId, runId, orcaTaskId, context } = retry.execution;
    const settled = {
      ...retry,
      execution: { ...retry.execution, resourceState: 'stopped', lastReceipt: receipt },
      resourceRelease: {
        dispatchId,
        releasedAt,
        receipt,
        receiptDigest: hash('sha256', receipt, 'hex'),
      },
      report: {
        manifestId: 'manifest',
        ingestedAt: releasedAt,
        event: { dispatchId, runId, orcaTaskId, runtimeId: context.runtimeId, outcome: 'failed' },
      },
    };
    records.mockResolvedValue([first, settled]);
    const pending = await read(page());
    expect(pending).toMatchObject({
      data: {
        coverage: 'partial',
        reconciliation: {
          finished: [{ dispatchId, lastReport: { outcome: 'failed' } }],
          superseded: [{ dispatchId: 'ctx_old', retry: dispatchId, exit: 'unknown' }],
        },
      },
    });
    const token = /--cursor (ack-retries\.[\w-]{43})"/.exec(JSON.stringify(pending))?.[1];
    if (!token) throw Error('Missing retry review');
    const cursor = cursorOf(await read(page(), token));
    expect(await read(page(), cursor)).toMatchObject({ data: { unchanged: true } });
    expect(JSON.stringify(pending)).not.toContain(receipt);
    for (const changed of [
      { ...settled, report: undefined },
      { ...settled, resourceRelease: undefined },
      { ...settled, resourceRelease: { ...settled.resourceRelease, dispatchId: 'wrong' } },
      {
        ...settled,
        resourceRelease: { ...settled.resourceRelease, receiptDigest: '0'.repeat(64) },
      },
      { ...settled, execution: { ...settled.execution, lastReceipt: 'other' } },
      {
        ...settled,
        report: { ...settled.report, event: { ...settled.report.event, runtimeId: 'other' } },
      },
      { ...settled, worktree: '/other' },
    ]) {
      records.mockResolvedValue([first, changed]);
      expect(JSON.stringify(await read(page()))).not.toContain('reviewRetries');
      expect(await read(page(), token)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    }
  });

  it('acknowledges an exact live retry only for this roster without proving predecessor exit', async () => {
    const { first, retry, previous } = retryPair();
    const live = row();
    live.projection.liveness.verdict = 'live';
    const snapshot = page(live);
    records.mockResolvedValue([first, retry]);
    const pending = await read(snapshot);
    expect(pending).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['prior-runtime-unreleased'],
        recheckCursor: null,
        reconciliation: {
          unverifiable: ['ctx_old'],
          superseded: [{ dispatchId: 'ctx_old', retry: 'ctx_one', exit: 'unknown' }],
        },
        reviewRetries: { mcp: 'cleo_session_board', params: { workers: true } },
      },
    });
    const token = /--cursor (ack-retries\.[\w-]{43})"/.exec(JSON.stringify(pending))?.[1];
    if (!token) throw Error('Expected a source-bound retry review');
    expect(pending).toMatchObject({ data: { reviewRetries: { params: { cursor: token } } } });
    const reviewed = await read(snapshot, token);
    const cursor = cursorOf(reviewed);
    expect(reviewed).toMatchObject({
      data: {
        retriesAcknowledged: true,
        reconciliation: {
          unverifiable: ['ctx_old'],
          superseded: [{ dispatchId: 'ctx_old', retry: 'ctx_one', exit: 'unknown' }],
          finished: [],
        },
      },
    });
    expect(await read(snapshot, cursor)).toMatchObject({ data: { unchanged: true } });
    expect(await read(snapshot)).toEqual(pending);
    const stale = { error: { code: 'E_CURSOR_STALE' } };
    expect(await read(page(row()), token)).toMatchObject(stale);
    expect(await read('orca-unavailable', token)).toMatchObject(stale);
    expect(await read(page(live, row('ctx_extra')), token)).toMatchObject(stale);
    const runs = [{ taskId: 'T4424' }];
    localRuns.mockResolvedValue({ summary: { active: 1 }, runs, reusable: true, digest: 'later' });
    expect(await read(snapshot, token)).toMatchObject(stale);
    expect(await read(snapshot, cursor)).toMatchObject(stale);
    const fresh = await read(snapshot);
    const review = /--cursor (ack-retries\.[\w-]{43})"/.exec(JSON.stringify(fresh))?.[1];
    if (!review) throw Error('Missing retry review for the new governed attempt');
    expect(await read(snapshot, review)).toMatchObject({
      data: { retriesAcknowledged: true, governed: { runs } },
    });
    localRuns.mockReset();
    records.mockResolvedValue([{ ...first, retiredAt: 'later' }, retry]);
    expect(await read(snapshot, token)).toMatchObject(stale);
    expect(await read(snapshot, cursor)).toMatchObject(stale);
    for (const saved of [
      [first],
      [previous, retry],
      [first, retry, retry],
      [first, { ...retry, execution: { ...retry.execution, promptDigest: 'different' } }],
      [first, { ...retry, execution: { ...retry.execution, startBinding: undefined } }],
      [first, { ...retry, execution: { ...retry.execution, runId: 'different' } }],
      [{ ...first, execution: { ...first.execution, resourceState: 'running' } }, retry],
    ]) {
      records.mockResolvedValue(saved);
      expect(JSON.stringify(await read(snapshot))).not.toContain('reviewRetries');
      expect(await read(snapshot, token)).toMatchObject(stale);
      expect(await read(snapshot, cursor)).toMatchObject(stale);
    }
  });

  it('keeps released finished workers visible, newest first and bounded', async ({
    onTestFinished,
  }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-24T05:00:00.000Z'));
    onTestFinished(() => clock.mockRestore());
    const released = (i: number, runtimeId = 'local-1') => {
      const dispatchId = 'ctx_' + i;
      const saved = { ...record(root, dispatchId, 'T' + i), recordId: 'record-' + i };
      saved.execution.context.runtimeId = runtimeId;
      const releasedAt = '2026-12-24T04:' + (10 + i) + ':00.000Z';
      const { runId, orcaTaskId } = saved.execution;
      return {
        ...saved,
        resourceRelease: { dispatchId, releasedAt, receipt: 'private', receiptDigest: 'private' },
        report: {
          manifestId: 'manifest-' + i,
          ingestedAt: releasedAt,
          event: {
            dispatchId,
            runId,
            orcaTaskId,
            runtimeId,
            outcome: 'succeeded',
            reportPath: 'reports/' + i + '.md',
            body: 'private-message',
          },
        },
      };
    };
    const finished = (i: number) => ({
      dispatchId: 'ctx_' + i,
      runId: 'run_one',
      taskId: 'T' + i,
      recordId: 'record-' + i,
      lastReport: {
        manifestId: 'manifest-' + i,
        ingestedAt: '2026-12-24T04:' + (10 + i) + ':00.000Z',
        outcome: 'succeeded',
        reportPath: 'reports/' + i + '.md',
      },
    });
    // An Orca restart changes the runtime, but the saved release still proves the exit.
    records.mockResolvedValue([released(0), released(1, 'prior-runtime')]);
    const result = await read(page());
    expect(result).toMatchObject({
      data: {
        coverage: 'complete',
        reconciliation: { finished: [finished(1), finished(0)], missing: [], unverifiable: [] },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|finishedOmitted/);
    const saved = Array.from({ length: 22 }, (_, i) => released(i));
    records.mockResolvedValue(saved.slice(0, 10));
    const cursor = cursorOf(await read(page()));
    records.mockResolvedValue(saved);
    expect(await read(page(), cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    const first = await read(page());
    expect(first).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['releases-omitted'],
        recheckCursor: null,
        reconciliation: {
          finished: Array.from({ length: 10 }, (_, i) => finished(21 - i)),
          finishedOmitted: { count: 12 },
          missing: [],
        },
      },
    });
    function next(result: Awaited<ReturnType<typeof read>>) {
      const match = /cleo session board --workers --cursor (releases\.\d+\.[\w-]{43})"/.exec(
        JSON.stringify(result),
      );
      if (!match) throw Error('Expected a passive release page command');
      return match[1];
    }
    const token = next(first);
    expect(first).toMatchObject({
      data: {
        reconciliation: {
          finishedOmitted: {
            mcp: 'cleo_session_board',
            params: { workers: true, cursor: token },
          },
        },
      },
    });
    records.mockResolvedValue([...saved].reverse());
    const second = await read(page(), token);
    expect(second).toMatchObject({
      data: {
        section: 'released',
        coverage: 'partial',
        recheckCursor: null,
        finished: Array.from({ length: 10 }, (_, i) => finished(11 - i)),
        finishedOmitted: { count: 2 },
      },
    });
    const last = await read(page(), next(second));
    expect(last).toMatchObject({
      data: { section: 'released', finished: [finished(1), finished(0)], recheckCursor: null },
    });
    expect(JSON.stringify(last)).not.toMatch(/private|finishedOmitted|unchanged/);
    const stale = { error: { code: 'E_CURSOR_STALE' } };
    expect(await read(page(), token.replace('.10.', '.20.'))).toMatchObject(stale);
    expect(await read('orca-timeout', token)).toMatchObject(stale);
    // Even a change outside the first two pages invalidates the continuation.
    records.mockResolvedValue(saved.slice(1));
    expect(await read(page(), token)).toMatchObject(stale);
    // The 11th release is at 04:21. Keep it in scope through the exact 24h boundary.
    records.mockResolvedValue(saved);
    const boundary = Date.parse('2026-12-25T04:21:00.000Z');
    clock.mockReturnValue(boundary);
    expect(await read(page())).toMatchObject({ data: { gaps: ['releases-omitted'] } });
    clock.mockReturnValue(boundary + 1);
    const mature = await read(page());
    const again = cursorOf(mature);
    expect(mature).toMatchObject({
      data: { reconciliation: { finishedOmitted: { count: 12, historicalOnly: true } } },
    });
    expect(await read(page(), again)).toMatchObject({ data: { unchanged: true } });
    expect(await read(page(), next(mature))).toMatchObject({ data: { section: 'released' } });
    records.mockResolvedValue(saved.slice(1));
    expect(await read(page(), again)).toMatchObject(stale);
    clock.mockReturnValue(boundary + 100_000_000);
    const damaged = released(0);
    damaged.resourceRelease.releasedAt = '';
    records.mockResolvedValue([damaged, ...saved.slice(1)]);
    expect(await read(page())).toMatchObject({ data: { gaps: ['releases-omitted'] } });
  });

  it('never hides a released worker without a report or calls that coverage complete', async () => {
    const saved = Array.from({ length: 12 }, (_, i) => ({
      ...record(root, 'ctx_' + i, 'T' + i),
      recordId: 'record-' + i,
      resourceRelease: { dispatchId: 'ctx_' + i, releasedAt: '2026-12-24T04:10:00.000Z' },
    }));
    const finished = saved.map(({ recordId, taskId, execution: { dispatchId, runId } }) => ({
      dispatchId,
      runId,
      taskId,
      recordId,
      status: 'released, no report',
      lastReport: null,
      command: 'cleo orchestrate worker read ' + recordId,
    }));
    records.mockResolvedValue(saved);
    const result = await read(page());
    // The limit on reported workers never shortens this list.
    expect(result).toMatchObject({
      data: {
        coverage: 'complete, 12 without report',
        reconciliation: { finished, missing: [] },
        recheckCursor: expect.stringMatching(/^workers\./),
      },
    });
    expect(JSON.stringify(result)).not.toContain('finishedOmitted');
    // An incomplete Orca inventory cannot hide a release that CLEO already proved.
    const limited = page();
    limited.result.page.hasMore = true;
    expect(await read(limited)).toMatchObject({
      data: { coverage: 'partial', reconciliation: { finished, missing: null } },
    });
    // Another dispatch's report does not count as this worker's report.
    const event = { dispatchId: 'other', runId: 'run_one', orcaTaskId: 'task_0' };
    records.mockResolvedValue([{ ...saved[0], report: { event } }]);
    expect(await read(page())).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['report-mismatch'],
        reconciliation: { finished: [finished[0]] },
      },
    });
  });

  it('keeps an unreported release beside its retry even with a lost start receipt', async () => {
    const first = {
      ...record(),
      retiredAt: 'then',
      resourceRelease: { dispatchId: 'ctx_one', releasedAt: 'then' },
    };
    const next = { ...record(root, 'ctx_two'), recordId: 'second' };
    const retry = {
      ...next,
      execution: { ...next.execution, orcaTaskId: 'task_one', retryOf: 'ctx_one' },
    };
    const worker = { ...row('ctx_two'), taskId: 'task_one' };
    worker.projection.taskId = worker.taskId;
    const retired = {
      recordId: 'record',
      taskId: 'T123',
      dispatchId: 'ctx_one',
      status: 'retired-unreported',
      lastReport: null,
      successor: { dispatchId: 'ctx_two', recordId: 'second' },
    };
    records.mockResolvedValue([retry, first]);
    const result = await read(page(worker));
    expect(result).toMatchObject({
      data: {
        coverage: 'complete, 1 without report',
        workers: [{ dispatchId: 'ctx_two', binding: 'verified' }],
        reconciliation: { finished: [retired], missing: [], new: [] },
        recheckCursor: expect.stringMatching(/^workers\./),
      },
    });
    if (!result.success || !('recheckCursor' in result.data) || !result.data.recheckCursor)
      throw new Error('missing roster cursor');
    const cursor = result.data.recheckCursor;
    // The predecessor's contradictory liveness does not erase an absent retry.
    const predecessor = page(row());
    expect(await read(predecessor, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    expect(await read(predecessor)).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['released-but-active'],
        workers: [{ dispatchId: 'ctx_one', binding: 'released-but-active' }],
        reconciliation: {
          retired: ['ctx_one'],
          finished: [retired],
          missing: [{ recordId: 'second', dispatchId: 'ctx_two' }],
        },
        recheckCursor: null,
      },
    });
    predecessor.result.page.hasMore = true;
    expect(await read(predecessor)).toMatchObject({
      data: { reconciliation: { finished: [retired], missing: null } },
    });
    // A conflict with Orca's live state does not invalidate the stored retry link.
    const releasedRetry = {
      ...retry,
      resourceRelease: { dispatchId: 'ctx_two', releasedAt: 'later' },
    };
    records.mockResolvedValue([first, releasedRetry]);
    expect(await read(page(worker))).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: ['released-but-active'],
        workers: [{ binding: 'released-but-active' }],
        reconciliation: { finished: [retired] },
        recheckCursor: null,
      },
    });
    const restarted = page(worker);
    restarted._meta.runtimeId = 'new-runtime';
    for (const snapshot of [restarted, page(worker, worker)]) {
      expect(await read(snapshot)).toMatchObject({
        data: {
          coverage: 'partial',
          reconciliation: {
            finished: [
              { recordId: 'second', taskId: retry.taskId, status: 'released, no report' },
              retired,
            ],
          },
          recheckCursor: null,
        },
      });
    }
    expect(await read(restarted)).toMatchObject({
      data: { workers: [{ binding: 'unbound', bindingReason: 'spawn-mismatch' }] },
    });
    records.mockResolvedValue([retry]);
    expect(await read(page(worker), cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
    const lost = { ...retry, execution: { ...retry.execution, dispatchId: null } };
    records.mockResolvedValue([first, lost]);
    expect(await read(page())).toMatchObject({
      data: {
        coverage: 'partial',
        reconciliation: {
          finished: [{ ...retired, successor: { recordId: 'second', dispatchId: null } }],
          unverifiableRecords: [{ recordId: 'second', reason: 'missing-dispatch-id' }],
        },
      },
    });
    // Never pair retries across runs, or pick one of two records for the same retry.
    for (const candidates of [
      [{ ...retry, execution: { ...retry.execution, runId: 'other' } }],
      [retry, { ...retry, recordId: 'third' }],
    ]) {
      records.mockResolvedValue([first, ...candidates]);
      expect(await read(page())).toMatchObject({
        data: {
          coverage: 'partial',
          gaps: expect.arrayContaining(['retry-mismatch']),
          reconciliation: { finished: [{ status: 'retired-unreported', successor: null }] },
          recheckCursor: null,
        },
      });
    }
  });

  it('never verifies a released dispatch still listed active by Orca', async () => {
    const worker = row();
    worker.projection.liveness.verdict = 'live';
    const snapshot = page(worker);
    records.mockResolvedValue([record()]);
    const cursor = cursorOf(await read(snapshot));
    const resourceRelease = { dispatchId: 'ctx_one', releasedAt: 'then' };
    const released = { ...record(), resourceRelease };
    for (const saved of [released, { ...released, retiredAt: 'then' }]) {
      records.mockResolvedValue([saved]);
      expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
      expect(await read(snapshot)).toMatchObject({
        data: {
          coverage: 'partial',
          gaps: expect.arrayContaining(['released-but-active']),
          workers: [
            {
              binding: 'released-but-active',
              taskId: 'T123',
              dispatchId: 'ctx_one',
              lastReport: null,
            },
          ],
          reconciliation: { new: [], unverifiable: ['ctx_one'] },
          recheckCursor: null,
        },
      });
    }
  });

  it('keeps conflicting receipts without trusting the active assignment or retry', async () => {
    const active = record();
    const retired = {
      ...active,
      recordId: 'older',
      retiredAt: 'then',
      resourceRelease: { dispatchId: 'ctx_one', releasedAt: 'then' },
    };
    records.mockResolvedValue([active]);
    const snapshot = page(row());
    const cursor = cursorOf(await read(snapshot));
    const pair = [active, retired];
    for (const order of [pair, pair.toReversed()]) {
      records.mockResolvedValue(order);
      expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
      expect(await read(snapshot)).toMatchObject({
        data: {
          coverage: 'partial',
          workers: [{ binding: 'ambiguous' }],
          reconciliation: { unverifiable: ['ctx_one'] },
          recheckCursor: null,
        },
      });
    }
    const next = record(root, 'ctx_two');
    records.mockResolvedValue([
      retired,
      { ...retired, recordId: 'other' },
      { ...next, execution: { ...next.execution, orcaTaskId: 'task_one', retryOf: 'ctx_one' } },
    ]);
    expect(await read(page())).toMatchObject({
      data: {
        coverage: 'partial',
        gaps: expect.arrayContaining(['ambiguous-binding']),
        reconciliation: {
          finished: [
            { recordId: 'older', successor: null },
            { recordId: 'other', successor: null },
          ],
        },
        recheckCursor: null,
      },
    });
  });

  it('preserves both current releases and never chooses a binding by record order', async () => {
    const pair = ['first', 'second'].map((recordId) => ({
      ...record(),
      recordId,
      resourceRelease: { dispatchId: 'ctx_one', releasedAt: 'then' },
    }));
    for (const order of [pair, pair.toReversed()]) {
      records.mockResolvedValue(order);
      for (const snapshot of [page(), page(row())]) {
        expect(await read(snapshot)).toMatchObject({
          data: {
            coverage: 'partial',
            gaps: expect.arrayContaining(['ambiguous-binding']),
            reconciliation: {
              finished: order.map(({ recordId }) => ({ recordId, status: 'released, no report' })),
              unverifiable: ['ctx_one'],
            },
            recheckCursor: null,
          },
        });
      }
    }
    for (const mixed of [
      [pair[0], record()],
      [record(), pair[0]],
    ]) {
      records.mockResolvedValue(mixed);
      expect(await read(page(row()))).toMatchObject({
        data: {
          workers: [{ binding: 'ambiguous' }],
          reconciliation: { finished: [{ recordId: 'first', status: 'released, no report' }] },
        },
      });
    }
  });

  it('reports a live dispatch from a lost start whose worktree is no longer linked', async () => {
    const path = '/unlinked/lost';
    const lost = record(path, 'ctx_lost', 'T200');
    Object.assign(lost.execution, { dispatchId: null, runId: null, orcaTaskId: null });
    records.mockResolvedValue([lost]);
    const worker = row('ctx_lost', path);
    worker.projection.liveness.verdict = 'live';
    // Another project's unlinked workspace stays out of this board.
    const snapshot = page(worker, row('ctx_foreign', '/unlinked/foreign'));
    const seen = (worktree: string) => ({
      data: {
        coverage: 'partial',
        workers: [
          {
            dispatchId: 'ctx_lost',
            binding: 'unbound',
            bindingReason: 'possible-lost-start',
            worktree,
            liveness: 'live',
          },
        ],
        reconciliation: { new: [], unverifiable: ['ctx_lost'] },
        recheckCursor: null,
      },
    });
    expect(await read(snapshot)).toMatchObject(seen('unlinked'));
    // An unreadable worktree list cannot prove that the worktree is unlinked.
    worktrees.mockReturnValue([]);
    expect(await read(snapshot)).toMatchObject(seen('unknown'));
  });

  it('shows a retired dispatch that is still live, even in an unlinked worktree', async () => {
    const path = '/linked/retired';
    const worker = row('ctx_one', path);
    worker.projection.liveness.verdict = 'live';
    const retired = { ...record(path), retiredAt: 'then' };
    records.mockResolvedValue([retired]);
    expect(await read(page(worker))).toMatchObject({
      data: {
        coverage: 'complete',
        workers: [
          { binding: 'retired', bindingReason: 'retired-but-live', taskId: 'T123', worktree: path },
        ],
        reconciliation: { new: [], missing: [], retired: ['ctx_one'], unverifiable: [] },
      },
    });
    worktrees.mockReturnValue([{ path: root }, { path }]);
    retired.sessionId = 'another';
    expect(await read(page(worker))).toMatchObject({
      data: {
        workers: [{ binding: 'unbound', bindingReason: 'spawn-mismatch' }],
        reconciliation: { new: [], retired: [], unverifiable: ['ctx_one'] },
        recheckCursor: null,
      },
    });
  });

  it('carries the reason Orca could not be read', async () => {
    for (const reason of [
      'orca-timeout',
      'orca-command-failed',
      'orca-invalid-json',
      'orca-invalid-response',
      'orca-unavailable',
    ] as const)
      expect(await read(reason)).toMatchObject({
        data: { coverage: 'unavailable', gaps: [reason], workers: null, recheckCursor: null },
      });
  });

  it('distinguishes failed reads and conflicting launches from absent mappings', async () => {
    records.mockRejectedValueOnce(Error('private error'));
    expect(await read(page(row()))).toMatchObject({
      data: {
        workers: [{ binding: 'unbound', bindingReason: 'records-unavailable' }],
        reconciliation: { new: null, missing: null, unverifiable: ['ctx_one'] },
        recheckCursor: null,
      },
    });
    const saved = record();
    saved.execution.runId = 'different-run';
    records.mockResolvedValue([saved]);
    expect(await read(page(row()))).toMatchObject({
      data: {
        workers: [{ binding: 'unbound', bindingReason: 'spawn-mismatch' }],
        reconciliation: { new: [], missing: null, unverifiable: ['ctx_one'] },
        recheckCursor: null,
      },
    });
  });

  it('shows a linked task worktree only on an exact current attempt', async () => {
    const path = '/linked/worker';
    const snapshot = page(row('ctx_one', path));
    const r = record(path);
    records.mockResolvedValue([r]);
    expect(await read(snapshot)).toMatchObject({
      data: { workers: [{ binding: 'verified', taskId: 'T123', recordId: 'record' }] },
    });
    for (const mismatch of [
      { sessionId: 'another' },
      { taskId: 'T222' },
      { worktree: root },
      ...[
        { runId: 'other' },
        { dispatchId: 'other' },
        { orcaTaskId: 'other' },
        { workspaceId: 'other' },
        { context: { runtimeId: 'other' } },
        { launch: { ...r.execution.launch, projectId: 'other' } },
        { launch: { ...r.execution.launch, projectRoot: '/other' } },
      ].map((change) => ({ execution: { ...r.execution, ...change } })),
    ]) {
      records.mockResolvedValue([{ ...r, ...mismatch }]);
      expect(await read(snapshot)).toMatchObject({ data: { workers: [] } });
    }
  });

  it('keeps a repeated local dispatch once without choosing a row or a task', async () => {
    records.mockResolvedValue([record()]);
    const cursor = cursorOf(await read(page(row())));
    const other = row('ctx_one', '/private/elsewhere');
    const foreign = row('ctx_foreign', '/private/elsewhere');
    for (const snapshot of [page(row(), other), page(other, row(), foreign, foreign)]) {
      expect(await read(snapshot, cursor)).toMatchObject({ error: { code: 'E_CURSOR_STALE' } });
      const result = await read(snapshot);
      expect(result).toMatchObject({
        data: {
          coverage: 'partial',
          workers: [
            { dispatchId: 'ctx_one', binding: 'ambiguous', bindingReason: 'duplicate-dispatch' },
          ],
          reconciliation: { new: [], unverifiable: ['ctx_one'] },
          recheckCursor: null,
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/T123|ctx_foreign|elsewhere|input_accepted/);
    }
    records.mockResolvedValue([]);
    expect(await read(page(other, row()))).toMatchObject({
      data: {
        workers: [{ dispatchId: 'ctx_one', binding: 'ambiguous' }],
        reconciliation: { new: [], unverifiable: ['ctx_one'] },
      },
    });
  });

  it('refuses ambiguous, duplicate and contradictory evidence', async () => {
    records.mockResolvedValue([record(), record()]);
    expect(await read(page(row()))).toMatchObject({
      data: { coverage: 'partial', workers: [{ binding: 'ambiguous' }], recheckCursor: null },
    });
    const bad = row('bad');
    bad.projection.runId = 'another';
    const wrong = row('wrong');
    wrong.workerState = 'stopped';
    expect(await read(page(row(), row(), bad, wrong))).toMatchObject({
      data: {
        coverage: 'partial',
        workers: [{ dispatchId: 'ctx_one', binding: 'ambiguous' }],
        recheckCursor: null,
      },
    });
  });

  it('does not leak unknown workspaces or remote rows', async () => {
    const unknown = row('unknown');
    unknown.projection.workspace.id = 'opaque';
    const remote = row('remote');
    remote.projection.host.kind = 'remote';
    expect(await read(page(unknown, remote))).toMatchObject({
      data: { coverage: 'partial', workers: [], recheckCursor: null },
    });
  });

  it('never treats a limited view, unreadable custody or missing identity as a complete empty list', async () => {
    for (const change of [
      { scope: { source: 'bound' } },
      { warnings: true },
      { page: { hasMore: true } },
      { page: { nextCursor: true } },
      { page: { total: 1 } },
    ]) {
      const snapshot = page();
      Object.assign(snapshot.result, change);
      expect(await read(snapshot)).toMatchObject({
        data: { coverage: 'partial', recheckCursor: null },
      });
    }
    records.mockRejectedValueOnce(Error('private-error'));
    expect(await read(page())).toMatchObject({
      data: { coverage: 'partial', gaps: ['records-unavailable'] },
    });
    identity.mockReturnValue(null);
    expect(await read(page())).toMatchObject({
      data: { coverage: 'partial', recheckCursor: null },
    });
  });

  it('rechecks without replay across reordering, other projects and sampling times', async () => {
    const two = row('ctx_two');
    const cursor = cursorOf(await read(page(two, row())));
    two.projection.liveness.observedAt++;
    expect(await read(page(row(), two, row('ctx_other', '/other')), cursor)).toEqual({
      success: true,
      data: { authority: 'evidence-only', source: 'orca', scope: 'local-active', unchanged: true },
    });
  });

  it('invalidates on membership, runtime, binding, project, stage, activity, liveness or outcome drift', async () => {
    const cursor = cursorOf(await read(page(row())));
    const stale = { success: false, error: { code: 'E_CURSOR_STALE' } };
    for (const snapshot of [page(), page(row('ctx_two')), page(row(), row('ctx_two'))]) {
      expect(await read(snapshot, cursor)).toMatchObject(stale);
    }
    const runtime = page(row());
    runtime._meta.runtimeId = 'different';
    expect(await read(runtime, cursor)).toMatchObject(stale);
    for (const change of [
      { outcome: 'completed' },
      { workspace: { kind: 'folder_or_worktree', id: 'replaced::' + root } },
      { stage: { ...row().projection.stage, activity: 'working' } },
      { provider: { id: 'codex' } },
      { liveness: { verdict: 'live' } },
      { stage: { ...row().projection.stage, detail: 'turn_started' } },
    ]) {
      const worker = row();
      Object.assign(worker.projection, change);
      expect(await read(page(worker), cursor)).toMatchObject(stale);
    }
    records.mockResolvedValueOnce([record()]);
    expect(await read(page(row()), cursor)).toMatchObject(stale);
    identity.mockReturnValue({ projectId: 'p2' });
    expect(await read(page(row()), cursor)).toMatchObject(stale);
  });

  it('fails closed on incomplete rechecks, unavailable probes and synchronous runner failures', async () => {
    const cursor = cursorOf(await read(page()));
    const limited = page();
    limited.result.scope.source = 'bound';
    const stale = { success: false, error: { code: 'E_CURSOR_STALE' } };
    expect(await read(limited, cursor)).toMatchObject(stale);
    expect(await read('orca-timeout', cursor)).toMatchObject(stale);
    expect(
      await readResumeWorkers(root, () => {
        throw Error('private');
      }),
    ).toMatchObject({
      success: true,
      data: { coverage: 'unavailable', workers: null, recheckCursor: null },
    });
  });
});
