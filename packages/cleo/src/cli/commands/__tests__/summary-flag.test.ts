/**
 * Unit tests for the `--summary` flag (T9932 · Saga T9855 · E9.5).
 *
 * Two layers:
 *  1. {@link renderSummary} direct — representative envelope shapes
 *     (single-task `cleo show`, list of tasks `cleo list`, generic SDK
 *     ListResponse, bare id payloads).
 *  2. `cliOutput` precedence — confirm `--summary` composes with the four
 *     `--output` modes from T9930 per the precedence rules in
 *     `summary-context.ts`:
 *       `--field`           > `--output non-envelope` > `--summary`
 *
 * @task T9932
 * @epic T9855
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFieldContext } from '../../field-context.js';
import { setFormatContext } from '../../format-context.js';
import { setOutputMode } from '../../output-context.js';
import { cliOutput } from '../../renderers/index.js';
import { renderOutputMode, renderSummary } from '../../renderers/output-mode.js';
import { setSummaryMode } from '../../summary-context.js';

// ---------------------------------------------------------------------------
// renderSummary — direct
// ---------------------------------------------------------------------------

describe('focus identity', () => {
  const identity = { id: 'T4194', type: 'task', status: 'pending', title: 'Order edits' };
  const focus = { identity, scope: { taskId: identity.id } };
  const blocker = { id: 'T4192', title: 'Conversion', reason: 'dependency' };

  it('labels the blocker separately from the requested task', () => {
    expect(renderSummary({ ...focus, blockers: [blocker] }).text).toBe(
      'T4194 [pending] Order edits [blocked by T4192]',
    );
  });

  it('bounds long blocker lists and omits rows without IDs', () => {
    const blockers = [{}, ...['T1', 'T2', 'T3', 'T4'].map((id) => ({ id }))];
    expect(renderSummary({ ...focus, blockers }).text).toBe(
      'T4194 [pending] Order edits [blocked by T1, T2, T3 +1]',
    );
  });

  it.each([
    { blockers: [] },
    { blockers: [blocker] },
    { blockers: [blocker, { id: 'T2' }], readyWave: [{ id: 'T3' }] },
    { brainContext: [{ id: 'O1' }] },
  ])('projects only the requested task with auxiliary data %j', (extra) => {
    const data = { ...focus, ...extra };
    expect(renderOutputMode('id', data).text).toBe('T4194');
    expect(renderOutputMode('count', data).text).toBe('1');
    const table = renderOutputMode('table', data).text;
    expect(table).toContain('T4194');
    expect(table).not.toMatch(/T4192|T2|T3|O1/);
  });

  it('keeps a minimal focus and a saga with members identifiable', () => {
    expect(renderSummary(focus).text).toBe('T4194 [pending] Order edits');
    const saga = {
      identity: { ...identity, id: 'SG-1', type: 'saga' },
      scope: { sagaId: 'SG-1' },
      members: [{ epicId: 'T2' }],
    };
    expect(renderOutputMode('id', saga).text).toBe('SG-1');
  });

  it('keeps an unrelated collection with identity metadata intact', () => {
    const data = { identity, items: [{ id: 'U1', title: 'User' }] };
    expect(renderOutputMode('id', data).text).toBe('U1');
    expect(renderSummary(data).text).toBe('U1 [] User');
  });
});

describe('renderSummary — single record', () => {
  it('renders a single-task envelope ({task: {id, status, title}})', () => {
    const out = renderSummary({
      task: { id: 'T9932', status: 'in_progress', title: 'Summary flag' },
    });
    expect(out.text).toBe('T9932 [in_progress] Summary flag');
  });

  it('renders a bare record envelope ({id, status, title})', () => {
    const out = renderSummary({ id: 'S-42', status: 'pending', title: 'Bare' });
    expect(out.text).toBe('S-42 [pending] Bare');
  });

  it('uses empty brackets when status is missing', () => {
    const out = renderSummary({ task: { id: 'T1', title: 'No status' } });
    expect(out.text).toBe('T1 [] No status');
  });

  it('uses empty trailing slot when title is missing', () => {
    const out = renderSummary({ task: { id: 'T1', status: 'done' } });
    expect(out.text).toBe('T1 [done] ');
  });
});

describe('renderSummary — list', () => {
  it('renders one line per task in a {tasks: []} envelope', () => {
    const out = renderSummary({
      tasks: [
        { id: 'T1', status: 'pending', title: 'first' },
        { id: 'T2', status: 'in_progress', title: 'second' },
        { id: 'T3', status: 'done', title: 'third' },
      ],
      total: 3,
    });
    expect(out.text).toBe('T1 [pending] first\nT2 [in_progress] second\nT3 [done] third');
  });

  it('renders one line per item in a generic ListResponse ({items: []})', () => {
    const out = renderSummary({
      items: [
        { id: 'A1', status: 'pending', title: 'alpha' },
        { id: 'A2', status: 'done', title: 'beta' },
      ],
    });
    expect(out.text).toBe('A1 [pending] alpha\nA2 [done] beta');
  });

  it('skips list entries that lack an id (consistent with --output id)', () => {
    const out = renderSummary({
      tasks: [
        { id: 'T1', status: 'pending', title: 'first' },
        { status: 'orphan', title: 'no-id' },
        { id: 'T3', status: 'done', title: 'third' },
      ],
    });
    expect(out.text).toBe('T1 [pending] first\nT3 [done] third');
  });

  it('emits NOTHING for an empty {tasks: []} — prose is not a summary row', () => {
    // gh#1317: `--summary` is 1 line per record, so zero records is zero lines.
    const out = renderSummary({ tasks: [] });
    expect(out.text).toBe('');
    expect(out.emptyReason).toBe('no-renderable-records');
  });

  it('emits NOTHING when no rows survive id-filtering', () => {
    const out = renderSummary({
      tasks: [{ status: 'orphan', title: 'a' }, { title: 'b' }],
    });
    expect(out.text).toBe('');
    expect(out.emptyReason).toBe('no-renderable-records');
  });
});

describe('renderSummary — title truncation', () => {
  it('truncates titles longer than 60 chars with a trailing ellipsis', () => {
    const longTitle = 'x'.repeat(80);
    const out = renderSummary({ task: { id: 'T1', status: 'pending', title: longTitle } });
    expect(out.text).not.toContain(longTitle);
    expect(out.text).toContain('…');
    // Per renderSummaryRow contract: `<id> [<status>] <title-truncated-60>`.
    // truncate keeps max-1 chars + '…' when shortened, so the title cell is
    // exactly 60 chars wide (59 'x' + '…').
    const expectedTitleCell = 'x'.repeat(59) + '…';
    expect(out.text).toBe(`T1 [pending] ${expectedTitleCell}`);
  });

  it('leaves titles of exactly 60 chars untouched (no ellipsis)', () => {
    const sixtyChar = 'y'.repeat(60);
    const out = renderSummary({ task: { id: 'T1', status: 'done', title: sixtyChar } });
    expect(out.text).toBe(`T1 [done] ${sixtyChar}`);
    expect(out.text).not.toContain('…');
  });
});

describe('renderSummary — unrecognised shapes', () => {
  it('returns typed empty reason text for an object with no id / tasks / items / task key', () => {
    const out = renderSummary({ foo: 'bar', count: 7 });
    expect(out.text).toBe('');
    expect(out.emptyReason).toBe('no-renderable-records');
  });

  it('returns typed empty reason text for null', () => {
    const out = renderSummary(null);
    expect(out.text).toBe('');
    expect(out.emptyReason).toBe('no-renderable-records');
  });

  it('returns typed empty reason text for primitive data', () => {
    expect(renderSummary('a-string')).toMatchObject({
      text: '',
      emptyReason: 'no-renderable-records',
    });
    expect(renderSummary(42)).toMatchObject({
      text: '',
      emptyReason: 'no-renderable-records',
    });
  });
});

// ---------------------------------------------------------------------------
// cliOutput precedence — confirm --summary composes with --output modes
// ---------------------------------------------------------------------------

describe('cliOutput — --summary precedence with --output modes', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    // JSON format keeps the render path predictable (no human chrome).
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    setFieldContext({ mvi: 'minimal', mviSource: 'default', expectsCustomMvi: false });
    setOutputMode('envelope');
    setSummaryMode(false);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    setOutputMode('envelope');
    setSummaryMode(false);
  });

  function captured(): string {
    return stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
  }

  it('T16669 counts repeated AgentMBX findings without disclosing their subjects or fixes', () => {
    setSummaryMode(true);
    const checks = Array.from({ length: 107 }, (_, i) => ({
      severity: i === 0 ? 'fail' : i < 20 ? 'warn' : 'ok',
      id: i === 0 ? 'relay-unconfirmed' : i < 20 ? 'stranded-mail' : 'health',
      subject: 'private mailbox',
      label: 'x'.repeat(300),
      fix: 'private repair',
    }));
    const data = {
      check: 'agentmbx',
      status: 'warning',
      message: 'private',
      details: {
        plan: { version: '0.5.130', action: 'adopt', secondInstalls: [] },
        agentmbxDoctor: { status: 'fail', checks },
      },
    };
    cliOutput(data, { command: 'doctor', operation: 'doctor.agentmbx.run' });
    expect(captured()).toBe(
      'AgentMBX 0.5.130 [warning] | plan=adopt | doctor=fail checks=107 | fail=1 relay-unconfirmed | warn=19 stranded-mail | Details via cleo agentmbx --json\n',
    );
    expect(Buffer.byteLength(captured()) * 100).toBeLessThan(
      Buffer.byteLength(JSON.stringify(data)),
    );
    expect(renderSummary(data, 'other').text).toBe('');
    stdoutSpy.mockClear();
    setSummaryMode(false);
    cliOutput(data, { command: 'doctor', operation: 'doctor.agentmbx.run' });
    expect(JSON.parse(captured()).data.details.agentmbxDoctor.checks).toEqual(checks);
  });

  it('T16669 distinguishes an absent host from a failed doctor and counts extra installs', () => {
    const check = {
      check: 'agentmbx',
      status: 'ok',
      details: { plan: { action: 'absent', version: null, secondInstalls: [] } },
    };
    expect(renderSummary(check, 'doctor.agentmbx.run').text).toContain(
      '[ok] | plan=absent | doctor=not-run',
    );
    const details = {
      plan: { action: 'upgrade-manually', version: '0.3.0', secondInstalls: ['private'] },
      agentmbxDoctor: null,
    };
    expect(renderSummary({ ...check, status: 'error', details }, 'doctor.agentmbx.run').text).toBe(
      'AgentMBX 0.3.0 [error] | plan=upgrade-manually | additional installs=1 | doctor=unavailable | Details via cleo agentmbx --json',
    );
  });

  it('T16669 bounds unique family names and keeps totals on one line', () => {
    const checks = Array.from({ length: 107 }, (_, i) => ({ id: `issue\n${i}`, severity: 'warn' }));
    const data = {
      check: 'agentmbx',
      status: 'warning',
      details: { agentmbxDoctor: { status: 'warn', checks } },
    };
    const { text } = renderSummary(data, 'doctor.agentmbx.run');
    expect(text).toContain('checks=107 | warn=107 issue 0, issue 1');
    expect(text).not.toMatch(/\n|issue 106/);
    expect(text.length).toBeLessThan(300);
  });

  it('summarizes a large selected run without repeating its criteria or hiding a failed continuation', () => {
    setSummaryMode(true);
    const criteria = Array.from({ length: 254 }, (_, i) => ({
      id: `C${i + 1}`,
      essential: i !== 1,
      status: i === 0 ? 'pass' : 'unknown',
      statement: `Step ${i + 1}\n${'proof '.repeat(60)}`,
    }));
    const live = {
      goal: 'recovery',
      status: 'running',
      runId: 'run-2',
      proven: 1,
      total: 254,
      bound: { stops: 0, sessionID: 'hidden-session' },
      criteria,
      cleo: { goal: criteria },
    };
    const report = {
      runtime: 'installed',
      live,
      goals: [{ slug: 'recovery' }],
      continuationWarning: 'No Stop has arrived.\nContinuation unproven.',
    };
    cliOutput(report, { command: 'goal status', operation: 'goal.status' });
    const line = captured().trim();
    expect(line).toContain('recovery [running] run run-2 | 1/254 proven');
    expect(line).toContain('driven=unknown stops=0 | open C3 Step 3');
    expect(line).toContain('No Stop has arrived. Continuation unproven.');
    expect(line).toContain('Omit --summary');
    expect(line).not.toMatch(/hidden-session|Step 4|\n/);
    // T16645: the installed CLI returned 118,157 bytes for a 254-criterion goal.
    expect(Buffer.byteLength(captured())).toBeLessThan(118_157 / 100);
    stdoutSpy.mockClear();
    setSummaryMode(false);
    cliOutput(report, { command: 'goal status', operation: 'goal.status' });
    expect(JSON.parse(captured()).data.live.criteria).toEqual(criteria);
  });

  it('distinguishes drafts, completed runs and project goal lists', () => {
    const draft = { runtime: 'not-installed', live: null, goals: [{ slug: 'draft' }] };
    expect(renderSummary(draft, 'goal.status').text).toContain(
      'No matching run returned [runtime not-installed]',
    );
    const live = { goal: 'done', runId: 'r', status: 'complete', proven: 4, total: 4 };
    const ended = renderSummary({ ...draft, runtime: 'installed', live }, 'goal.status').text;
    expect(ended).toContain('done [complete] run r | 4/4 proven');
    expect(ended).not.toMatch(/open |driven=/);
    const open = { goals: [{ goal: 'work', status: 'paused', title: 'Plan' }] };
    expect(renderSummary(open, 'goal.status').text).toBe('work [paused] Plan');
    const list = { goals: [{ slug: 'work', state: 'waiting', title: 'Plan' }] };
    expect(renderSummary(list, 'goal.list').text).toBe('work [waiting] Plan');
  });

  it('T16684 keeps board totals separate from ranked tasks and points to saved plans', () => {
    const metrics = {
      totalTasks: 4844,
      activeEpics: 2,
      totalEpics: 181,
      actionable: 3101,
      blocked: 602,
      openBugs: 5,
    };
    const ready = Array.from({ length: 349 }, (_, i) => ({
      id: `T${i + 1}`,
      title: 'Check\nplans',
      priority: 'high',
      reasons: ['x'.repeat(160)],
    }));
    const data = { metrics, ready };
    setSummaryMode(true);
    cliOutput(data, { command: 'plan', operation: 'tasks.plan' });
    expect(captured()).toBe(
      '4844 tasks | 2/181 active epics | 3101 actionable | 602 blocked | 5 open bugs | 349 ranked | Top T1 [high] Check plans | Saved plans via cleo plan | Board via cleo next --all\n',
    );
    expect(Buffer.byteLength(captured()) * 100).toBeLessThan(
      Buffer.byteLength(JSON.stringify(data)),
    );
    stdoutSpy.mockClear();
    setSummaryMode(false);
    cliOutput(data, { command: 'plan', operation: 'tasks.plan' });
    expect(JSON.parse(captured()).data).toEqual(data);
  });

  it('T16617 gives a line per plan, one for a single plan and a text for none', () => {
    const line = {
      ref: 'read-lab-reports',
      title: 'Read lab\nreports',
      state: 'active',
      progress: { proven: 1, total: 3 },
      people: ['anna (claude)'],
      next: { text: 'Name the values', source: 'criterion' },
      waitsFor: null,
    };
    const one =
      'read-lab-reports [active] Read lab reports | 1/3 | anna (claude) | next Name the values';
    setSummaryMode(true);
    cliOutput(
      { total: 1, plans: [line], plan: line },
      { command: 'plan', operation: 'tasks.plans' },
    );
    expect(captured()).toBe(`${one}\n`);
    const waits = { ...line, ref: 'b', people: [], waitsFor: { what: 'an answer of the owner' } };
    expect(
      renderSummary({ total: 3, plans: [line, waits] }, 'tasks.plans').text.split('\n'),
    ).toEqual([
      one,
      'b [active] Read lab reports | 1/3 | nobody | next Name the values | waits for an answer of the owner',
      '1 more',
    ]);
    // The step of a save comes with its age (T16858).
    const age = 'saved 3 days ago, check first whether it is done';
    const old = { ...line, next: { text: 'Name the values', source: 'save', ref: 'r1', age } };
    expect(renderSummary({ total: 1, plans: [old] }, 'tasks.plans').text).toBe(`${one} (${age})`);
    expect(renderSummary({ total: 0, plans: [] }, 'tasks.plans').text).toContain('No open plan');
  });

  it('T16617 tells the step of a changed plan from the open criterion of the locked goal', () => {
    const live = {
      goal: 't001',
      status: 'running',
      runId: 'r1',
      proven: 1,
      total: 2,
      criteria: [{ id: 'C2', statement: 'Write two', essential: true, status: 'fail' }],
    };
    const planChange = { next: 'Write three', read: 'cleo plan marker-plan' };
    const { text } = renderSummary(
      { runtime: 'installed', live, goals: [], planChange },
      'goal.status',
    );
    expect(text).toContain('plan changed next Write three cleo plan marker-plan');
    expect(text).toContain('goal criterion open C2 Write two');
  });

  it('T16684 shows zeros for an empty board without making up a candidate', () => {
    const metrics = {
      totalTasks: 0,
      activeEpics: 0,
      totalEpics: 0,
      actionable: 0,
      blocked: 0,
      openBugs: 0,
    };
    const { text } = renderSummary({ metrics, ready: [] }, 'tasks.plan');
    expect(text).toContain(
      '0 tasks | 0/0 active epics | 0 actionable | 0 blocked | 0 open bugs | 0 ranked',
    );
    expect(text).not.toContain('Top');
  });

  it('--summary alone renders 1-line-per-record (envelope mode default)', () => {
    setSummaryMode(true);
    cliOutput(
      { task: { id: 'T9932', status: 'in_progress', title: 'Summary flag' } },
      { command: 'show' },
    );
    expect(captured()).toBe('T9932 [in_progress] Summary flag\n');
  });

  it('--summary list emits one line per task', () => {
    setSummaryMode(true);
    cliOutput(
      {
        tasks: [
          { id: 'T1', status: 'pending', title: 'first' },
          { id: 'T2', status: 'done', title: 'second' },
        ],
        total: 2,
      },
      { command: 'list' },
    );
    expect(captured()).toBe('T1 [pending] first\nT2 [done] second\n');
  });

  it('--summary + --output silent → silent wins (no stdout)', () => {
    setSummaryMode(true);
    setOutputMode('silent');
    cliOutput(
      { task: { id: 'T9932', status: 'pending', title: 'Summary flag' } },
      { command: 'show' },
    );
    expect(captured()).toBe('');
  });

  it('--summary + --output count → count wins (numeric output)', () => {
    setSummaryMode(true);
    setOutputMode('count');
    cliOutput({ tasks: [{ id: 'T1' }, { id: 'T2' }, { id: 'T3' }], total: 3 }, { command: 'list' });
    expect(captured()).toBe('3\n');
  });

  it('--summary + --output id → id wins (one id per line)', () => {
    setSummaryMode(true);
    setOutputMode('id');
    cliOutput(
      {
        tasks: [
          { id: 'T1', title: 'a' },
          { id: 'T2', title: 'b' },
        ],
      },
      { command: 'list' },
    );
    expect(captured()).toBe('T1\nT2\n');
  });

  it('--summary + --output table → table wins (full ASCII table)', () => {
    setSummaryMode(true);
    setOutputMode('table');
    cliOutput(
      { tasks: [{ id: 'T1', status: 'pending', priority: 'high', title: 'first' }] },
      { command: 'list' },
    );
    const out = captured();
    // Table renderer emits a header line with all four columns.
    expect(out).toContain('id');
    expect(out).toContain('status');
    expect(out).toContain('priority');
    expect(out).toContain('title');
    expect(out).toContain('T1');
    // NOT the summary 1-line shape.
    expect(out).not.toBe('T1 [pending] first\n');
  });
});

describe('cliOutput — --summary + --field precedence', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    setFieldContext({ mvi: 'minimal', mviSource: 'default', expectsCustomMvi: false });
    setOutputMode('envelope');
    setSummaryMode(false);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    setFieldContext({ mvi: 'minimal', mviSource: 'default', expectsCustomMvi: false });
    setSummaryMode(false);
  });

  it('--field wins over --summary (single-field scalar)', () => {
    setSummaryMode(true);
    setFieldContext({
      mvi: 'minimal',
      mviSource: 'default',
      expectsCustomMvi: false,
      field: 'title',
    });
    cliOutput(
      { task: { id: 'T9932', status: 'in_progress', title: 'Summary flag' } },
      { command: 'show' },
    );
    const out = stdoutSpy.mock.calls.map((c) => String(c[0])).join('');
    // --field extraction emits just the scalar, NOT the summary 1-liner.
    expect(out).toBe('Summary flag\n');
  });
});
