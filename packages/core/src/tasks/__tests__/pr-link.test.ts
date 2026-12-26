/**
 * Linked PR object on a task (T14922).
 *
 * @task T14922
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Row {
  action: string;
  taskId: string;
  detailsJson: string;
}
let log: Row[] = [];
let tasks = new Set<string>();

vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: async () => ({
    appendLog: async (e: { action: string; taskId: string; details: unknown }) => {
      log.push({ action: e.action, taskId: e.taskId, detailsJson: JSON.stringify(e.details) });
    },
    loadSingleTask: async (id: string) => (tasks.has(id) ? { id } : null),
    queryAuditLog: async (q: { taskIds?: string[]; actions: string[] }) =>
      log.filter(
        (r) =>
          (q.taskIds === undefined || q.taskIds.includes(r.taskId)) && q.actions.includes(r.action),
      ),
  }),
}));

const { ciStateOf, linkedPrsFor, linkPrToTasks, linkTaskPr, refreshPrLinks } = await import(
  '../pr-link.js'
);
const { REVIEW_VERDICT_ACTION } = await import('../review-verdict.js');
type PrSnapshot = import('../pr-link.js').PrSnapshot;

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

/** A gh stand-in whose answer the test changes between calls. */
function ghAt(snap: PrSnapshot) {
  const current = { ...snap };
  return {
    current,
    deps: { readPr: vi.fn(async () => ({ ...current })) },
  };
}

function verdict(id: string, headSha: string): void {
  log.push({
    action: REVIEW_VERDICT_ACTION,
    taskId: 'T1',
    detailsJson: JSON.stringify({
      id,
      taskId: 'T1',
      ac: 'AC1',
      prNumber: 7,
      headSha,
      verdict: 'met',
      reason: 'ok',
      reviewer: { sessionId: 'ses_r', agentId: 'rev' },
      createdAt: `2026-12-14T00:00:0${id.length}Z`,
    }),
  });
}

describe('linked PR on a task (T14922)', () => {
  beforeEach(() => {
    log = [];
    tasks = new Set(['T1', 'T2']);
  });

  it('AC1: records number, head and CI state, and binds each verdict to its head', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'pending' });
    const link = await linkTaskPr('/p', { taskId: 'T1', prNumber: 7 }, gh.deps, {
      CLEO_AGENT_ID: 'worker-1',
    });
    expect(link).toMatchObject({
      taskId: 'T1',
      prNumber: 7,
      headSha: HEAD_A,
      ciState: 'pending',
      source: 'link',
      by: 'worker-1',
    });
    verdict('v1', HEAD_A);
    const [linked] = await linkedPrsFor('/p', ['T1']);
    expect(linked).toMatchObject({ prNumber: 7, headSha: HEAD_A, ciState: 'pending' });
    expect(linked?.verdicts).toEqual([
      expect.objectContaining({ id: 'v1', headSha: HEAD_A, stale: false }),
    ]);
    expect(linked?.staleVerdictCount).toBe(0);
    expect(await linkedPrsFor('/p', ['T2'])).toEqual([]);
  });

  it('shares one PR snapshot across distinct tasks and re-reads on the next call', async () => {
    const gh = ghAt({ headSha: HEAD_B, state: 'OPEN', ciState: 'success' });
    gh.deps.readPr.mockResolvedValueOnce({ headSha: HEAD_A, state: 'OPEN', ciState: 'pending' });
    const input = { taskIds: ['T1', 'T2', 'T1'], prNumber: 7 };
    const env = { CLEO_AGENT_ID: 'agent' };
    const first = await linkPrToTasks('/p', input, gh.deps, env);
    expect(gh.deps.readPr).toHaveBeenCalledTimes(1);
    expect(first.map((row) => row.taskId)).toEqual(['T1', 'T2']);
    expect(log).toHaveLength(2);
    for (const row of first) {
      expect(row).toMatchObject({
        headSha: HEAD_A,
        ciState: 'pending',
        by: 'agent',
        source: 'link',
      });
    }
    verdict('v1', HEAD_A);
    await linkPrToTasks('/p', input, gh.deps, env);
    expect(gh.deps.readPr).toHaveBeenCalledTimes(2);
    const links = await linkedPrsFor('/p', input.taskIds);
    expect(links.map((row) => row.headSha)).toEqual([HEAD_B, HEAD_B]);
    expect(links[0]?.staleVerdictCount).toBe(1);
  });

  it('validates the full selection before reading GitHub or writing any links', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'none' });
    const link = (taskIds: string[]) => linkPrToTasks('/p', { taskIds, prNumber: 7 }, gh.deps, {});
    await expect(link([])).resolves.toEqual([]);
    await expect(link(['T1', 'T9'])).rejects.toThrow(/T9 not found/);
    expect(gh.deps.readPr).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    gh.deps.readPr.mockRejectedValueOnce(new Error('GitHub unavailable'));
    await expect(link(['T1', 'T2'])).rejects.toThrow('GitHub unavailable');
    expect(log).toEqual([]);
  });

  it('refuses a task that does not exist', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'none' });
    await expect(linkTaskPr('/p', { taskId: 'T9', prNumber: 7 }, gh.deps, {})).rejects.toThrow(
      /T9 not found/,
    );
    expect(log).toEqual([]);
  });

  it('AC2: a refresh records a changed head and CI state, and leaves an unchanged PR alone', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'pending' });
    await linkTaskPr('/p', { taskId: 'T1', prNumber: 7 }, gh.deps, {});
    const quiet = await refreshPrLinks('/p', ['T1'], gh.deps, {});
    expect(quiet).toEqual([expect.objectContaining({ prNumber: 7, changed: false })]);
    expect(log.filter((r) => r.action === 'pr.link')).toHaveLength(1);

    gh.current.headSha = HEAD_B;
    gh.current.ciState = 'success';
    const [moved] = await refreshPrLinks('/p', undefined, gh.deps, {});
    expect(moved).toMatchObject({ changed: true, link: { headSha: HEAD_B, ciState: 'success' } });
    expect((await linkedPrsFor('/p', ['T1']))[0]).toMatchObject({
      headSha: HEAD_B,
      ciState: 'success',
    });
  });

  it('AC2: a PR gh cannot read is reported with the link it had', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'none' });
    await linkTaskPr('/p', { taskId: 'T1', prNumber: 7 }, gh.deps, {});
    gh.deps.readPr.mockRejectedValueOnce(new Error('gh: not found'));
    const [r] = await refreshPrLinks('/p', ['T1'], gh.deps, {});
    expect(r).toMatchObject({ changed: false, error: 'gh: not found', link: { headSha: HEAD_A } });
  });

  it('AC3: a verdict recorded on a head the PR no longer has is flagged stale', async () => {
    const gh = ghAt({ headSha: HEAD_A, state: 'OPEN', ciState: 'success' });
    await linkTaskPr('/p', { taskId: 'T1', prNumber: 7 }, gh.deps, {});
    verdict('v1', HEAD_A);
    gh.current.headSha = HEAD_B;
    await refreshPrLinks('/p', ['T1'], gh.deps, {});
    verdict('v22', HEAD_B);
    const [linked] = await linkedPrsFor('/p', ['T1']);
    expect(linked?.verdicts.map((v) => [v.id, v.stale])).toEqual([
      ['v1', true],
      ['v22', false],
    ]);
    expect(linked?.staleVerdictCount).toBe(1);
  });
});

describe('ciStateOf (T14922)', () => {
  it('reads failure first, then pending, then success; none without checks', () => {
    expect(ciStateOf([])).toBe('none');
    expect(ciStateOf([{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe('success');
    expect(
      ciStateOf([
        { name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'b', status: 'IN_PROGRESS', conclusion: null },
      ]),
    ).toBe('pending');
    expect(
      ciStateOf([
        { name: 'a', status: 'IN_PROGRESS', conclusion: null },
        { name: 'b', status: 'COMPLETED', conclusion: 'FAILURE' },
      ]),
    ).toBe('failure');
    expect(ciStateOf([{ __typename: 'StatusContext', state: 'PENDING' }])).toBe('pending');
  });
});
