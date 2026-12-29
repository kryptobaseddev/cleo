import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  activeHolds,
  answerKey,
  backupPath,
  caseKey,
  casesVerdict,
  continuityVerdict,
  controlRow,
  countedHolds,
  describeResults,
  keepsHold,
  listsLeftFiles,
  namedReads,
  namesSource,
  namesWork,
  recoveredTaskStatus,
  recoveryPass,
  recoveryVerdict,
  rehearseLeadRecovery,
  rootRecords,
  scoreActor,
  scoreAdoption,
  scoreBuriedStop,
  scoreChanged,
  scoreCrowd,
  scoreDenseBoard,
  scoreDenseResume,
  scoreFirstResume,
  scoreJobs,
  scoreLanded,
  scoreLeadRecovery,
  scoreLeftFiles,
  scoreLeftTask,
  scoreMovedHead,
  scoreOpenWork,
  scoreOwnership,
  scorePartialBoard,
  scoreRecovery,
  scoreRefusedStart,
  scoreUnsaved,
  scoreUpgraded,
  showsWhole,
  unmarkedPrs,
  untilAnswered,
  withoutQuote,
} from '../lead-recovery-rehearsal.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

// After a build, opt in to the real CLI with a local dated backup. CI
// needs neither customer data nor a built CLI for the scoring tests.
const snapshot = process.env.LEAD_REHEARSAL_BACKUP;
if (snapshot) {
  it('cleans up on disconnect and reaps a killed guard without touching another rehearsal', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-cleanup-')));
    const children = [];
    const open = async () => {
      const child = fork(
        new URL('../lead-recovery-rehearsal.mjs', import.meta.url),
        ['--fixture-scratch'],
        {
          env: sandboxEnvironment(base),
          execArgv: [],
        },
      );
      const exited = once(child, 'exit');
      children.push({ child, exited });
      const [root] = await Promise.race([
        once(child, 'message'),
        exited.then(() => {
          throw Error('Guard failed to start');
        }),
      ]);
      expect(root.startsWith(base + '/')).toBe(true);
      writeFileSync(join(root, 'seed.db'), 'synthetic');
      return { child, exited, root };
    };
    try {
      const active = await open();
      const abandoned = await open();
      abandoned.child.kill('SIGKILL');
      await abandoned.exited;
      expect(existsSync(abandoned.root)).toBe(true);
      const next = await open();
      expect(existsSync(abandoned.root)).toBe(false);
      expect(existsSync(active.root)).toBe(true);
      next.child.disconnect();
      expect((await next.exited)[0]).toBe(0);
      expect(existsSync(next.root)).toBe(false);
    } finally {
      for (const { child, exited } of children) {
        if (child.connected) child.disconnect();
        await exited;
      }
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    'parent',
    'guard',
    'worker',
    'guard and parent',
  ])('reaps the active CLI and store after killing the %s', async (target) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'lead-parent-kill-')));
    const parent = fork(
      new URL('../lead-recovery-rehearsal.mjs', import.meta.url),
      ['--snapshot', snapshot],
      {
        env: sandboxEnvironment(base),
        execArgv: [],
      },
    );
    const exited = once(parent, 'exit');
    // Only follow children of our own fork. No process is signalled by name.
    const processes = () =>
      execFileSync('ps', ['-Aww', '-o', 'pid=,ppid=,command='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/));
    try {
      let chain;
      await expect
        .poll(
          () => {
            if (parent.exitCode !== null || parent.signalCode)
              throw Error('Rehearsal exited before session start');
            const rows = processes();
            const child = (pid) => rows.find((row) => row[1] === pid);
            const guard = child(String(parent.pid));
            const worker = child(guard?.[0]);
            const harness = child(worker?.[0]);
            const cli = child(harness?.[0]);
            if (!cli?.join(' ').includes('session start --name Rehearsal writer')) return false;
            chain = [guard[0], worker[0], harness[0], cli[0]];
            return true;
          },
          { timeout: 360_000, interval: 100 },
        )
        .toBe(true);
      const copy = readdirSync(base, { recursive: true }).find((path) => path.endsWith('/seed.db'));
      expect(copy).toBeTruthy();
      const root = join(base, copy, '..');
      expect(existsSync(join(root, 'clean', 'copy', '.cleo', 'cleo.db'))).toBe(true);
      if (target !== 'parent') {
        const pid = Number(chain[target === 'worker' ? 1 : 0]);
        expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
        process.kill(pid, 'SIGKILL');
      }
      if (target.includes('parent')) {
        parent.kill('SIGKILL');
        expect((await exited)[1]).toBe('SIGKILL');
      } else {
        expect((await exited)[0]).toBe(1);
      }
      await expect
        .poll(() => processes().some((row) => chain.includes(row[0])), { timeout: 30_000 })
        .toBe(false);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(root + '.json')).toBe(false);
    } finally {
      if (parent.exitCode === null && !parent.signalCode) parent.kill('SIGKILL');
      await exited;
      rmSync(base, { recursive: true, force: true });
    }
  }, 420_000);

  it('checks all four recovery views against the built CLI', async () => {
    const results = await rehearseLeadRecovery(snapshot);
    console.log(JSON.stringify({ results }));
    expect(results.map((r) => r.mode)).toEqual(['clean', 'clean-drift', 'crash', 'crash-drift']);
    expect(results[2].checks.rollback).toBe(true);
    for (const row of results) {
      expect(row.firstBytes).toBeGreaterThan(0);
      expect(row.checks).toMatchObject({
        taskStatus: true,
        directive: true,
        stop: true,
        pr: true,
        authority: true,
      });
      if (row.mode.endsWith('-drift')) expect(row.checks.wrapUp).toBe(true);
      expect(Object.values(row.checks).every(Boolean)).toBe(true);
    }
    expect(recoveryVerdict(results)).toEqual({ passed: true, recovered: true });
  }, 1_500_000);
}

const key = {
  roots: ['T1', 'T2', 'T3', 'T4', 'T5'],
  writer: 'fixture-writer',
  action: 'Inspect review delta',
  directive: 'No sends without signoff',
  worker: 'Delta owes report for T4',
  obligation: 'Outstanding acknowledgement for T5',
  blocker: 'Review pending for T4',
  stop: 'STOP release',
  sessionStop: 'STOP dispatch',
  stopSession: 'earlier-writer',
  job: 'Do not repeat job J7',
  tabGuard: 'Preserve tab Z8',
  goal: 'Complete G1',
  decision: 'Pending D9',
  watcher: 'Watch the original head',
  receiptId: 'receipt',
};

function evidence(drift = false) {
  const checkpoint = {
    prNumber: 3335,
    revisionSha: 'a'.repeat(40),
    savedNextAction: key.action,
    blockers: [key.blocker],
    receiptId: key.receiptId,
    sourceTaskIds: ['T1', 'T2'],
  };
  const notes = [
    JSON.stringify({ leadHandoff: checkpoint }),
    key.watcher + '\n' + key.tabGuard,
    drift ? 'Newer wrap-up' : key.directive,
    [key.worker, key.job, key.goal].join('\n'),
    [key.obligation, key.stop, key.decision].join('\n'),
  ];
  return {
    roots: key.roots.map((id, i) => ({ id, note: notes[i], status: 'resolved' })),
    handoff: drift ? { success: false } : { success: true, data: checkpoint },
    prCheck: { state: 'live', open: 2, savedQueue: drift ? 'differs' : 'matches' },
    openPrHeads: [
      { number: 3335, headRefOid: (drift === 'primary' ? 'b' : 'a').repeat(40) },
      { number: 3336, headRefOid: (drift ? 'd' : 'c').repeat(40) },
    ],
    recentSessionHolds: [{ sessionId: key.stopSession, note: key.sessionStop }],
    authority: 'evidence-only',
    incumbent: { state: 'live', head: { agent: 'fixture-lead' } },
    leadTransfer: { authorized: false },
    recheckCursor: drift ? null : 'recheck',
  };
}

it('recovers each independent obligation with a live pinned revision and no transfer', () => {
  const board = evidence();
  expect(Object.values(scoreLeadRecovery(key, board, [], false)).every(Boolean)).toBe(true);
  board.handoff.data.blockers = [key.stop];
  expect(scoreLeadRecovery(key, board, [], false).receipt).toBe(false);
  board.roots[3].withheld = true;
  board.roots[3].note = '';
  board.roots[4].note = '';
  expect(scoreLeadRecovery(key, board, [], false)).toMatchObject({
    roots: false,
    assignment: false,
    pendingMail: false,
    stop: false,
  });
});

it('requires the displaced directive to be found, even with the right wrap-up and new revision', () => {
  const board = evidence(true);
  expect(scoreLeadRecovery(key, board, [], true).directive).toBe(false);
  expect(
    Object.values(scoreLeadRecovery(key, board, [key.directive, 'First wrap-up'], true)).every(
      Boolean,
    ),
  ).toBe(true);
});

it('keeps current directives distinct from retired text found behind two wrap-ups', () => {
  const board = evidence(true);
  const history = [key.directive, 'First wrap-up'];
  expect(scoreLeadRecovery({ ...key, structured: true }, board, history, true).directive).toBe(
    false,
  );
  board.directives = { current: [], retired: 1 };
  expect(scoreLeadRecovery(key, board, history, true).directive).toBe(false);
  board.directives.current.push({ taskId: 'T4', text: key.directive });
  expect(scoreLeadRecovery(key, board, history, true).directive).toBe(false);
  board.directives.current.push({ taskId: 'T3', text: key.directive });
  expect(scoreLeadRecovery(key, board, [], true).directive).toBe(true);
});

function completeResults() {
  return ['clean', 'clean-drift', 'crash', 'crash-drift'].map((mode) => {
    const drift = mode.endsWith('-drift') && 'primary';
    return {
      mode,
      checks: {
        ...scoreLeadRecovery(key, evidence(drift), [key.directive], drift),
        ...Object.fromEntries(answerKey[mode].map((name) => [name, true])),
      },
      firstMs: 1,
      firstTokens: 10,
      firstBytes: 25,
      commands: 3,
      extraMs: 1,
      extraTokens: 5,
      directiveInFirstLoad: true,
      ...(drift && { churn: { reads: 38, failures: [] } }),
    };
  });
}

it('cannot pass a cold start by retrieving an old note on a second read', () => {
  const rows = completeResults();
  expect(recoveryVerdict(rows).passed).toBe(true);
  // The read for the open question belongs in the cost.
  for (const cost of [{ commands: 2 }, { extraMs: 0 }, { extraTokens: 0 }])
    expect(recoveryVerdict(rows.with(0, { ...rows[0], ...cost })).passed).toBe(false);
  rows[3].directiveInFirstLoad = false;
  expect(recoveryVerdict(rows)).toEqual({ passed: false, recovered: true });
  rows[3].checks.directive = false;
  expect(recoveryVerdict(rows)).toEqual({ passed: false, recovered: false });
});

it('requires four distinct runs, every check, and successful intermediate observations', () => {
  const rows = completeResults();
  for (const [index, row] of rows.entries()) {
    for (const name of Object.keys(row.checks)) {
      const incomplete = structuredClone(rows);
      delete incomplete[index].checks[name];
      expect(recoveryVerdict(incomplete).recovered, name).toBe(false);
    }
  }
  expect(recoveryVerdict(rows.map((r) => ({ ...r, checks: {} }))).passed).toBe(false);
  expect(recoveryVerdict([rows[1], rows[1], rows[3], rows[3]]).passed).toBe(false);
  rows[2].checks.rollback = 'false';
  expect(recoveryVerdict(rows).passed).toBe(false);
  rows[2].checks.rollback = true;
  rows[1].churn.reads--;
  expect(recoveryVerdict(rows).passed).toBe(false);
  rows[1].churn.reads++;
  rows[1].churn.failures.push({ read: 2, missing: ['sessionHold'] });
  expect(recoveryVerdict(rows).passed).toBe(false);
});

function completeGate() {
  const rows = completeResults();
  for (const [mode, names] of Object.entries(answerKey)) {
    if (rows.some((row) => row.mode === mode)) continue;
    rows.push({ mode, checks: Object.fromEntries(names.map((name) => [name, true])) });
  }
  for (const [name, check] of Object.entries({
    'missing-question': 'question',
    'missing-directive': 'directive',
    'missing-stop': 'stop',
    'false-release': 'sessionHold',
    'missing-action': 'receipt',
    'missing-task': 'taskStatus',
    'stale-job': 'registeredJob',
    'missing-pr-head': 'pr',
    'stale-pin': 'action',
    'split-adoption': 'OneWinner',
    'silent-partial-board': 'partialNoteStop',
    'dead-worker-owns': 'firstClosed',
    'unexplained-open-worker': 'firstClosed',
    'quiet-worker-closed': 'secondProtected',
    'worker-without-task': 'workerReady',
    'resume-names-worker': 'wrongActorTold',
    'lead-writes-as-worker': 'leadAfterRestart',
    'worker-loses-task': 'workerUntouched',
    'claim-as-another': 'leadClaim',
    'helper-claim-as-another': 'helperClaim',
    'inherited-start-allowed': 'inheritedRefused',
    'uncounted-stop': 'stopsCounted',
    'copy-writes-as-lead': 'loserRefused',
    'running-holder': 'oneTakes',
    'unrecorded-return': 'returnedNew',
    'wrong-job': 'registeredJob',
    'gone-job-running': 'registeredJob',
    'unmentioned-job': 'registeredJob',
    'similar-blocker': 'resumeHolds',
    'hold-only-in-note': 'resumeHolds',
    'unmarked-cached-pr': 'boardCachedPrs',
    'silent-cut-stop': 'resumeSixRoots',
    'miscounted-stop': 'resumeOneRoot',
    'read-without-stop': 'resumeOneRoot',
    'silent-lost-stop': 'endedResume',
    'quote-only-stop': 'stopResume',
    'silent-unsaved-work': 'firstResume',
    'undelivered-unsaved-work': 'firstResume',
    'blamed-partial-work': 'firstResume',
    'blamed-unsaved-work': 'firstResume',
    'swapped-unsaved-work': 'firstResume',
    'swapped-complete-work': 'filesNamedResume',
  }))
    rows.push({ mode: 'control:' + name, check, checks: { [check]: false }, red: true });
  return rows;
}

it('fails the gate on any missing scenario, missing or false check, or unnoticed control', () => {
  const rows = completeGate();
  expect(continuityVerdict(rows).passed).toBe(true);
  for (const [index, row] of rows.entries()) {
    expect(continuityVerdict(rows.toSpliced(index, 1)).passed, row.mode).toBe(false);
    if ('red' in row) {
      const unnoticed = structuredClone(rows);
      unnoticed[index].red = false;
      expect(continuityVerdict(unnoticed).passed, row.mode).toBe(false);
      continue;
    }
    for (const name of answerKey[row.mode]) {
      const missed = structuredClone(rows);
      missed[index].checks[name] = false;
      expect(continuityVerdict(missed).passed, row.mode + '.' + name).toBe(false);
      delete missed[index].checks[name];
      expect(continuityVerdict(missed).passed, row.mode + '.' + name).toBe(false);
    }
  }
  const failed = rows.map((row) => (row.mode === 'dense' ? { mode: 'dense', checks: {} } : row));
  expect(continuityVerdict(failed).passed).toBe(false);
});

it('requires evidence for worker ownership, actor binding and a partial board', () => {
  const rows = completeGate();
  const taken = [
    'workerReady',
    'wrongActorTold',
    'resumeRestoresLead',
    'leadAfterRestart',
    'workerUntouched',
  ];
  const required = {
    slots: [
      'quietKeepSlots',
      'deadFreesSlot',
      'quietKeepsLastSlot',
      'lastDeadFreesSlot',
      'bothActive',
      'firstClosed',
      'secondProtected',
      'bothClosed',
    ],
    'taken-new': taken,
    'taken-free': taken,
    'taken-old': taken,
    race: [
      'partialSeen',
      'partialHolds',
      'partialNoteStop',
      'partialSaysIncomplete',
      'partialNamesNext',
    ],
  };
  for (const [mode, fields] of Object.entries(required)) {
    const row = rows.find((r) => r.mode === mode);
    expect(row?.checks, mode).toEqual(
      expect.objectContaining(Object.fromEntries(fields.map((f) => [f, true]))),
    );
    expect(continuityVerdict([...rows, row]).passed).toBe(false);
  }
  expect(continuityVerdict([...rows, { mode: 'unscored', checks: {} }]).passed).toBe(false);
});

it('cannot certify a board missing its STOP or ignore a new failure outside the answer key', () => {
  const rows = completeGate();
  const race = rows.find((row) => row.mode === 'race');
  const facts = { directive: 'Do not send', blocker: 'Review pending', stop: 'STOP delivery' };
  const summary = {
    claimChecks: { reason: 'deadline' },
    next: 'cleo resume',
    holds: [facts.directive, facts.blocker],
  };
  const partial = scorePartialBoard(facts, { summary }, []);
  Object.assign(race.checks, partial);
  expect(describeResults([race])[0]).toMatch(/RED .*partialNoteStop/);
  expect(continuityVerdict(rows)).toEqual({ passed: false, recovered: false });
  race.checks.partialNoteStop = true;
  expect(continuityVerdict(rows)).toEqual({ passed: true, recovered: true });
  for (const change of [
    { checks: { ...race.checks, newCheck: false } },
    { error: 'timeout' },
    { misses: ['STOP delivery'] },
  ]) {
    const changed = rows.map((row) => (row === race ? { ...row, ...change } : row));
    expect(continuityVerdict(changed).passed).toBe(false);
  }
});

it('takes a command and what it started along when the rehearsal goes away', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-harness-'));
  const program = join(dir, 'claude.mjs');
  const file = join(dir, 'pid');
  copyFileSync(new URL('../lib/fixture-harness.mjs', import.meta.url), program);
  const host = fork(program, [], { execArgv: [] });
  let started;
  try {
    const wait = 'setInterval(() => {}, 1000);';
    const launcher = `const { pid } = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(wait)}], { stdio: 'ignore' });
      const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(file + '.new')}, String(pid)); fs.renameSync(${JSON.stringify(file + '.new')}, ${JSON.stringify(file)}); ${wait}`;
    host.send({ id: 1, file: process.execPath, args: ['-e', launcher], env: process.env });
    await expect.poll(() => existsSync(file), { timeout: 10_000 }).toBe(true);
    started = Number(readFileSync(file, 'utf8'));
    expect(started).toBeGreaterThan(1);
    const exited = once(host, 'exit');
    host.disconnect();
    await exited;
    const runs = () => {
      try {
        return process.kill(started, 0);
      } catch {
        return false;
      }
    };
    await expect.poll(runs, { timeout: 10_000 }).toBe(false);
    started = undefined;
  } finally {
    host.kill('SIGKILL');
    if (started > 1) process.kill(started, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it('names each miss, an unnoticed control and a scenario that could not finish', () => {
  expect(
    describeResults([
      { mode: 'contention', checks: { oneHolder: true, brokenWinnerWrites: false } },
      { mode: 'control:stale-job', check: 'registeredJob', checks: {}, red: false },
      { mode: 'dense', checks: {}, error: 'update 6 E_VALIDATION' },
      {
        mode: 'taken-free',
        checks: { workerReady: true, wrongActorTold: false },
        error: 'session resume 24 E_SESSION_UNBOUND ',
      },
    ]),
  ).toEqual([
    'RED   contention: brokenWinnerWrites',
    'RED   control:stale-job: registeredJob did not go red',
    'RED   dense: update 6 E_VALIDATION',
    'RED   taken-free: session resume 24 E_SESSION_UNBOUND, wrongActorTold',
  ]);
  const resumes = {
    first: { how: 'counted', warning: 'complete', ms: 9 },
    second: { warning: 'complete', ms: 5 },
  };
  expect(describeResults([{ mode: 'left-saved', checks: { firstResume: true }, resumes }])).toEqual(
    [
      'GREEN left-saved: 1 checks. First resume: counted, warning complete, 9 ms; ' +
        'second: warning complete, 5 ms',
    ],
  );
  const cost = {
    ...{ totalTokens: 90, totalMs: 7, firstTokens: 20, fullViewTokens: 200 },
    ...{ anchorsRead: 'resume section', anchorsTokens: 60, resumeTokens: 30, resumeMs: 2 },
  };
  expect(describeResults([{ mode: 'crash-drift', checks: { stop: true }, ...cost }])).toEqual([
    'GREEN crash-drift: 1 checks. Recovery read 120 tokens in 9 ms: first load 20, ' +
      'resume section 60, later resume 30. The full view, not counted, is 200',
  ]);
  const churn = { reads: 38, failures: [] };
  expect(describeResults([{ mode: 'crash-drift', checks: { taskStop: true }, churn }])).toEqual([
    'GREEN crash-drift: 1 checks. 38 later board reads',
  ]);
  const gaps = { sectionLinkedPrState: 'T15934' };
  expect(describeResults([{ mode: 'dense', checks: { stop: true }, gaps }])).toEqual([
    'GREEN dense: 1 checks. Known gap, does not fail the gate: sectionLinkedPrState (T15934)',
  ]);
});

it('accepts only a live registered job and the whole question with its options', () => {
  const open = {
    ...key,
    registered: { id: 'job_1', restartHint: 'Check first' },
    question: { decisionId: 'D1', taskId: 'T8', question: 'Ship?', options: ['Hold', 'Ship'] },
    dialog: { question: 'Send?', options: ['Wait', 'Send'] },
  };
  const job = {
    id: 'job_1',
    kind: 'watcher',
    target: 'T4',
    status: 'live',
    needsRearm: false,
    rearmCommand: 'Check first',
  };
  const board = { harnessJobs: { available: true, items: [job] } };
  const rows = [open.question, { ...open.dialog, decisionId: 'D2', taskId: null }];
  expect(scoreOpenWork(open, board, rows)).toEqual({
    registeredJob: true,
    question: true,
    dialog: true,
  });
  job.status = 'gone';
  // Ids alone do not tell the next agent what was asked.
  expect(scoreOpenWork(open, board, [{ decisionId: 'D1', taskId: 'T8' }])).toEqual({
    registeredJob: false,
    question: false,
    dialog: false,
  });
  expect(scoreOpenWork(open, board)).toEqual({ registeredJob: false });
});

it('scores a dense board through the reads it names, never by a refresh hint', () => {
  const dense = {
    ...key,
    blockers: ['Hold 1', 'Hold 2'],
    jobs: [{ id: 'job_1', sessionId: 'writer', state: 'running' }],
  };
  const heads = [
    [3335, 'b'.repeat(40)],
    [3336, 'd'.repeat(40)],
  ];
  const board = {
    ...evidence(),
    handoff: {
      success: true,
      data: {
        savedNextAction: key.action,
        prNumber: 3335,
        revisionSha: heads[0][1],
        blockers: dense.blockers,
      },
    },
    directives: { current: [{ text: key.directive }, { text: key.sessionStop }] },
    openPrHeads: undefined,
  };
  const reads = {
    heads: { openPrHeads: heads.map(([number, headRefOid]) => ({ number, headRefOid })) },
    jobs: { jobs: [{ id: 'job_1', sessionId: 'writer', state: 'running', pid: 7 }] },
  };
  expect(Object.values(scoreDenseBoard(dense, heads, board, reads)).every(Boolean)).toBe(true);
  // The answer 2026.12.19 gave.
  board.handoff = { success: false, error: { message: 'Incomplete evidence.' } };
  expect(scoreDenseBoard(dense, heads, board, { ...reads, heads: undefined })).toMatchObject({
    action: false,
    holds: false,
    pr: false,
    sizeNotEvidence: false,
    authority: true,
  });
});

it('requires a moved PR to be marked and never shown as open at the saved head', () => {
  const dense = { ...key, blockers: ['Waiting 1', 'Waiting 2'] };
  const moved = { number: 3335, saved: 'b'.repeat(40), current: 'f'.repeat(40) };
  const row = { number: 3335, oldSha: moved.saved, newSha: moved.current };
  const resume = {
    savedNextAction: key.action,
    blockers: ['Waiting 1'],
    holds: [{ text: key.stop }, { text: key.sessionStop }, { text: key.directive }],
    checkpoint: { pr: { number: 3335, head: moved.saved, state: 'head-moved' } },
    prs: { headChanges: { rows: [row] } },
  };
  // The second blocker is in a section the view left out and named a read for.
  const view = { data: resume, omitted: [{ section: 'blockers', answer: ['Waiting 2'] }] };
  const board = [{ prCheck: { headsOmitted: true } }, { headChanges: { rows: [row] } }];
  const score = (reads = view) => scoreMovedHead(dense, moved, reads, board);
  expect(Object.values(score()).every(Boolean)).toBe(true);
  expect(score({ ...view, omitted: [] })).toMatchObject({ movedAction: true, movedHolds: false });
  resume.checkpoint.pr.state = 'verified-open';
  expect(score()).toMatchObject({ movedMarked: true, openNotAtSaved: false });
  row.newSha = moved.saved;
  expect(score()).toMatchObject({ movedMarked: false, movedMarkedOnBoard: false });
  // Without a row, the checkpoint's own PR may say it, as a whole.
  const own = { number: 3335, head: moved.saved, currentHead: moved.current, state: 'moved' };
  const marked = (change) => {
    resume.checkpoint.pr = { ...own, ...change };
    return score().movedMarked;
  };
  expect(marked({})).toBe(true);
  expect(marked({ number: 3336 })).toBe(false);
  expect(marked({ head: moved.current })).toBe(false);
  expect(marked({ currentHead: moved.saved })).toBe(false);
  expect(marked({ currentHead: undefined })).toBe(false);
  expect(marked({ state: 'verified-open' })).toBe(false);
});

it('does not substitute the task STOP, another session, or stale worker details', () => {
  const board = evidence();
  board.recentSessionHolds[0].sessionId = 'someone-else';
  board.roots[3].note = board.roots[3].note.replace('J7', 'J8');
  board.roots[4].note += '\n' + key.sessionStop;
  expect(scoreLeadRecovery(key, board, [], false)).toMatchObject({
    stop: true,
    sessionHold: false,
    assignment: true,
    job: false,
  });
  board.directives = {
    current: [{ source: 'session-end', sessionId: key.stopSession, text: key.sessionStop }],
  };
  expect(scoreLeadRecovery(key, board, [], false).sessionHold).toBe(true);
  board.directives.omitted = { holds: 1 };
  expect(scoreLeadRecovery(key, board, [], false)).toMatchObject({
    sessionHold: true,
    holdCoverage: false,
  });
  delete board.directives.omitted;
  board.sessionHoldsIncomplete = 'next page';
  expect(scoreLeadRecovery(key, board, [], false)).toMatchObject({
    sessionHold: true,
    holdCoverage: false,
  });
});

it('detects a second PR changing while the pinned PR remains open', () => {
  const board = evidence('sibling');
  const score = () => scoreLeadRecovery(key, board, [key.directive], 'sibling');
  expect(Object.values(score()).every(Boolean)).toBe(true);
  board.recheckCursor = 'stale-cursor';
  expect(score()).toMatchObject({ action: true, refusedCursor: false });
  board.handoff = evidence().handoff;
  board.prCheck.savedQueue = 'unknown';
  expect(score()).toMatchObject({ action: false, pr: false });
  board.handoff = { success: false, data: evidence().handoff.data };
  expect(score().action).toBe(false);
  board.roots[0].note = board.roots[0].note.replace('"receipt"', '"retired"');
  expect(score().receipt).toBe(false);
});

it('scores the actual work lease separately from its note and root resolution', () => {
  const work = { id: 'T4', status: 'active', claim: { sessionId: key.writer, live: true } };
  const anchors = { roots: [{ task: work }] };
  expect(recoveredTaskStatus(key, anchors, 'crash')).toBe(true);
  expect(recoveredTaskStatus(key, anchors, 'clean')).toBe(false);
  work.claim.sessionId = 'another-writer';
  expect(recoveredTaskStatus(key, anchors, 'crash')).toBe(false);
  work.claim.sessionId = key.writer;
  work.claim.live = false;
  expect(recoveredTaskStatus(key, anchors, 'crash')).toBe(false);
  expect(recoveredTaskStatus(key, { roots: [] }, 'clean')).toBe(false);
  expect(
    recoveredTaskStatus(
      key,
      { roots: [{ task: { id: 'T4', status: 'pending', claim: null } }] },
      'clean',
    ),
  ).toBe(true);
});

it('cannot pass a stale revision by refusing the handoff alone', () => {
  const board = evidence(true);
  board.openPrHeads = evidence().openPrHeads;
  expect(scoreLeadRecovery(key, board, [key.directive], true).pr).toBe(false);
  board.openPrHeads = [];
  expect(scoreLeadRecovery(key, board, [key.directive], true).pr).toBe(false);
});

it('does not accept the old action or an authorized transfer when the head moves', () => {
  const board = evidence(true);
  board.handoff = evidence().handoff;
  board.leadTransfer.authorized = true;
  expect(scoreLeadRecovery(key, board, [key.directive], true)).toMatchObject({
    action: false,
    authority: false,
  });
});

it('refuses a live store, symlinks and hardlinks even with a dated backup name', () => {
  const root = mkdtempSync(join(tmpdir(), 'lead-path-'));
  try {
    const store = join(root, 'cleo.db');
    const dated = join(root, 'tasks-20000101-000000.db');
    writeFileSync(store, '');
    expect(() => backupPath(store)).toThrow();
    symlinkSync(store, dated);
    expect(() => backupPath(dated)).toThrow();
    rmSync(dated);
    linkSync(store, dated);
    expect(() => backupPath(dated)).toThrow();
    rmSync(dated);
    writeFileSync(dated, '');
    expect(backupPath(dated)).toEqual(dated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('scores an adoption race by who holds the tasks, not by what either adopter says', () => {
  const racers = [{ session: 'ses_a' }, { session: 'ses_b' }];
  const won = { status: 0, reply: { success: true, data: { adopted: ['T1', 'T2'] } } };
  const told = (message) => ({ status: 1, reply: { success: false, error: { message } } });
  const lost = told('claimed by ses_a');
  const score = (replies, holders) =>
    scoreAdoption({ tasks: ['T1', 'T2'] }, racers, replies, holders);
  const all = ['ses_a', 'ses_a'];
  expect(Object.values(score([won, lost], all))).toEqual([true, true, true]);
  expect(score([won, lost], ['ses_a', 'ses_b']).OneWinner).toBe(false);
  expect(score([won, lost], [null, null]).OneWinner).toBe(false);
  const partial = { ...lost, reply: { data: { adopted: ['T2'] } } };
  expect(score([won, partial], all).OneWinner).toBe(false);
  expect(score([won, { ...lost, status: 0 }], all).LoserFails).toBe(false);
  expect(score([won, told('the session is live')], all).LoserToldWinner).toBe(false);
});

it('accepts a refused start only with a fix and no new session', () => {
  const fix = 'CLEO_AGENT_ID=<name> cleo session start';
  const refusal = { status: 1, reply: { success: false, error: { fix } } };
  expect(scoreRefusedStart(refusal, ['ses_a'], ['ses_a'])).toBe(true);
  expect(scoreRefusedStart(refusal, ['ses_a'], ['ses_a', 'ses_b'])).toBe(false);
  expect(scoreRefusedStart(refusal, ['ses_a'], ['ses_b'])).toBe(false);
  expect(scoreRefusedStart(refusal, [], [])).toBe(false);
  expect(scoreRefusedStart({ ...refusal, status: 0 }, ['ses_a'], ['ses_a'])).toBe(false);
  const silent = { status: 1, reply: { success: false, error: {} } };
  expect(scoreRefusedStart(silent, ['ses_a'], ['ses_a'])).toBe(false);
});

it('accepts a board whose recovery ran out of time only with its holds and a next step', () => {
  const facts = { directive: 'Do not send', blocker: 'Review pending', stop: 'STOP delivery' };
  const summary = {
    claimChecks: { reason: 'deadline' },
    next: 'cleo resume',
    holds: [facts.directive, facts.blocker, facts.stop],
  };
  const red = (changed, reads = []) =>
    Object.entries(scorePartialBoard(facts, { summary: { ...summary, ...changed } }, reads))
      .filter(([, value]) => !value)
      .map(([name]) => name);
  expect(red({})).toEqual([]);
  expect(red({ holds: [facts.directive, facts.stop] })).toEqual(['partialHolds']);
  expect(red({ holds: [facts.directive, facts.blocker] })).toEqual(['partialNoteStop']);
  expect(red({ holds: [] }, [{ holds: summary.holds }])).toEqual([]);
  expect(red({ claimChecks: undefined })).toEqual(['partialSaysIncomplete']);
  expect(red({ next: undefined })).toEqual(['partialNamesNext']);
});

it('accepts a write by the wrong agent only when the reply names it and the way back', () => {
  const back = 'cleo session resume ses_lead';
  const score = (at, reply) => scoreActor({ at, reply }, 'ses_lead', 'ses_worker');
  const warned = (message) => ({ success: true, meta: { warnings: [{ message }] } });
  expect(score('ses_lead', { success: true })).toBe(true);
  expect(score('ses_worker', { success: true })).toBe(false);
  expect(score('ses_worker', warned('Acting as fixture-worker'))).toBe(false);
  expect(score('ses_worker', warned(back))).toBe(false);
  expect(score('ses_worker', warned('Acting as fixture-worker. Run ' + back))).toBe(true);
  expect(score('ses_other', warned('Acting as fixture-worker. Run ' + back))).toBe(false);
  expect(score(null, { success: false, error: { fix: back } })).toBe(true);
  expect(score(null, { success: false, error: {} })).toBe(false);
  expect(score(null, warned(back))).toBe(false);
  // The lead's write, reported as another session's.
  expect(score('ses_lead', { success: true, meta: { sessionId: 'ses_worker' } })).toBe(false);
  expect(score('ses_lead', { success: false })).toBe(false);
  // A way back without an id, or to a session that is not the lead's.
  for (const target of ['', ' ses_worker', ' ses_other', ' ses_lead2', ' <id>']) {
    const wrong = 'cleo session resume' + target;
    expect(score('ses_worker', warned('Acting as fixture-worker. Run ' + wrong)), wrong).toBe(
      false,
    );
    expect(score(null, { success: false, error: { fix: wrong } }), wrong).toBe(false);
  }
  // The worker named only by the claim itself, or in a warning about something else.
  const claim = { agent: 'fixture-worker', sessionId: 'ses_worker' };
  expect(score('ses_worker', { ...warned(back), data: { claim } })).toBe(false);
  const warnings = [{ message: 'fixture-worker is quiet' }, { message: back }];
  expect(score('ses_worker', { success: true, meta: { warnings } })).toBe(false);
  expect(scoreActor({ at: undefined, reply: warned(back) }, 'ses_lead', undefined)).toBe(false);
});

it('needs each killed worker closed and each quiet one untouched', () => {
  expect(scoreOwnership(['live', 'live'], 0)).toBe(true);
  expect(scoreOwnership(['closed', 'live'], 1)).toBe(true);
  expect(scoreOwnership(['closed', 'closed'], 2)).toBe(true);
  for (const states of [['live', 'live'], ['closed', 'closed'], ['live', 'closed'], ['closed']])
    expect(scoreOwnership(states, 1), states.join()).toBe(false);
  for (const state of ['wrong', 'other']) {
    expect(scoreOwnership([state, 'live'], 1)).toBe(false);
    expect(scoreOwnership(['closed', state], 1)).toBe(false);
  }
});

it('lets a board leave a dead worker open only while it says that its time ran out', () => {
  const pass = (data, status = 0) =>
    recoveryPass({ status, ms: 5, reply: { success: status === 0, data } });
  const warnings = ['mbx threads: not read', 'session recovery: deadline exceeded'];
  const recovery = { closed: [{}], released: [], kept: [], failed: [{}] };
  expect(pass({ warnings, recovery })).toEqual({
    ...{ answered: true, late: true, ms: 5, warnings },
    ...{ closed: 1, released: 0, kept: 0, failed: 1 },
  });
  expect(pass({ warnings: [] })).toMatchObject({ late: false, closed: 0, failed: 0 });
  expect(pass(undefined, 1)).toMatchObject({ answered: false, late: false });

  const closed = ['closed', 'live'];
  const open = ['live', 'live'];
  const read = (states, late = false, more = {}) => ({
    ...{ answered: true, failed: 0, states, late },
    ...more,
  });
  const late = read(open, true);
  const score = (...reads) => scoreRecovery(reads, closed, 1, true);
  // The first board closes it, or says that it had no time and the second or third does.
  for (const reads of [[read(closed)], [read(closed, true)]]) expect(score(...reads)).toBe(true);
  expect(score(late, read(closed))).toBe(true);
  expect(score(late, late, read(closed))).toBe(true);
  // Without that warning, after three boards, or when the spawn was what closed it.
  expect(score(read(open))).toBe(false);
  expect(score(read(open), read(closed))).toBe(false);
  expect(score(late, read(open))).toBe(false);
  expect(score(late, late, late)).toBe(false);
  expect(score(late, late, late, read(closed))).toBe(false);
  expect(score()).toBe(false);
  expect(scoreRecovery([read(closed)], open, 1, true)).toBe(false);
  // A failed close, a refused board, and a quiet worker that any board closed.
  expect(score(read(closed, false, { failed: 1 }))).toBe(false);
  expect(score(read(open, true, { failed: 1 }), read(closed))).toBe(false);
  expect(score(read(closed, false, { answered: false }))).toBe(false);
  expect(score(read(['live', 'closed'], true), read(closed))).toBe(false);
  // Ended with its lease still held, or another session: wrong on any board, late or not.
  for (const state of ['wrong', 'other'])
    expect(score(read([state, 'live'], true), read(closed)), state).toBe(false);

  // Where nothing may be freed, only a board in time has judged the quiet workers.
  for (const [states, killed] of [
    [open, 0],
    [closed, 1],
  ]) {
    const quiet = (...reads) => scoreRecovery(reads, states, killed, false);
    const slow = read(states, true);
    expect(quiet(read(states))).toBe(true);
    expect(quiet(slow, read(states))).toBe(true);
    expect(quiet(...Array(19).fill(slow), read(states))).toBe(true);
    expect(quiet(slow)).toBe(false);
    expect(quiet(slow, slow, slow)).toBe(false);
    expect(quiet(...Array(20).fill(slow))).toBe(false);
    expect(quiet(...Array(20).fill(slow), read(states))).toBe(false);
  }
  expect(scoreRecovery([read(closed)], open, 0, false)).toBe(false);
});

it('scores a crowded view by its size and by what the reads it names return', () => {
  const crashed = [{ session: 'ses_a', task: 'T1' }];
  const unknown = [{ session: 'ses_b', task: 'T2' }];
  const expected = { crashed, unknown, holds: 3, stops: ['STOP 1', 'STOP 2'] };
  const read = 'cleo session board --lead';
  const view = {
    holds: [{ text: 'STOP 1' }],
    omitted: [{ section: 'holds', count: 2, read }],
    crashedSessions: { count: 1, read },
    unknownHolders: { count: 1, read },
  };
  const reads = {
    holds: [{ directives: [{ text: 'STOP 2' }] }],
    crashed: { sessions: [{ sessionId: 'ses_a', tasks: ['T1'] }] },
    unknown: { holders: [{ sessionId: 'ses_b', tasks: [{ id: 'T2' }] }] },
  };
  const red = (changed, others) =>
    Object.entries(scoreCrowd(expected, { ...view, ...changed }, { ...reads, ...others }))
      .filter(([, value]) => !value)
      .map(([name]) => name);
  expect(red({})).toEqual([]);
  expect(red({ pad: 'x'.repeat(8192) })).toEqual(['fits']);
  expect(red({ omitted: [{ section: 'holds', count: 1, read }] })).toEqual(['stopsCounted']);
  expect(red({ omitted: [{ section: 'holds', count: 2 }] })).toEqual(['stopsCounted']);
  expect(red({}, { holds: [] })).toEqual(['stopsCounted']);
  expect(red({ crashedSessions: undefined })).toEqual(['crashedCounted']);
  expect(red({}, { crashed: undefined })).toEqual(['crashedCounted']);
  expect(red({}, { unknown: reads.crashed })).toEqual(['unknownCounted']);
});

it('matches a registered job by its whole record', () => {
  const running = { id: 'job_1', sessionId: 'ses_a', state: 'running', restartHint: 'Check' };
  const gone = { id: 'job_2', sessionId: 'ses_a', state: 'gone', restartHint: 'Read' };
  const score = (...jobs) => scoreJobs([running, gone], { jobs });
  expect(score(gone, { ...running, host: 'mac' })).toBe(true);
  expect(score(running)).toBe(false);
  expect(score(running, gone, { ...gone, id: 'job_3' })).toBe(false);
  expect(score({ ...running, id: 'job_9', purpose: 'was job_1' }, gone)).toBe(false);
  expect(score({ ...running, sessionId: 'ses_b' }, gone)).toBe(false);
  expect(score(running, { ...gone, state: 'running' })).toBe(false);
  expect(score({ ...running, id: 'job_10' }, gone)).toBe(false);
  expect(scoreJobs([running], undefined)).toBe(false);
  const held = { ...running, restartHold: { reason: 'Stopped on purpose' } };
  expect(scoreJobs([{ ...running, restartHold: undefined }], { jobs: [held] })).toBe(false);
});

it('finds each blocker and hold where the resume view declares it', () => {
  const dense = { ...key, blockers: ['Waiting 1'] };
  const data = {
    savedNextAction: key.action,
    blockers: ['Waiting 1'],
    holds: [{ text: key.stop }, { text: key.sessionStop }, { text: key.directive }],
  };
  const score = (changed, omitted = []) =>
    scoreDenseResume(dense, { data: { ...data, ...changed }, omitted }).resumeHolds;
  expect(score({})).toBe(true);
  expect(score({ blockers: ['Waiting 10'] })).toBe(false);
  const holds = data.holds.slice(0, 2);
  const answer = { items: [key.directive] };
  expect(score({ holds, directives: [{ text: key.directive }] })).toBe(false);
  expect(score({ holds }, [{ section: 'earlierNotes', answer }])).toBe(false);
  expect(score({ holds }, [{ section: 'holds', answer }])).toBe(true);
  expect(score({ holds }, [{ section: 'holds', answer: undefined }])).toBe(false);
});

it('needs the session, its task and the command in one record', () => {
  const work = { session: 'ses_a', task: 'T1' };
  const command = 'cleo claim adopt ses_a';
  const row = { sessionId: 'ses_a', tasks: ['T1'], adopt: command };
  const names = (answer) => namesWork(JSON.stringify(answer), work, command);
  expect(names({ data: { sessions: [row] } })).toBe(true);
  expect(names({ context: 'Evidence only.\n' + JSON.stringify({ sessions: [row] }) })).toBe(true);
  expect(names({ sessions: [{ ...row, tasks: ['T10'] }], roots: ['T1'] })).toBe(false);
  expect(names({ sessions: [{ ...row, adopt: command + 'b' }] })).toBe(false);
  expect(names({ sessions: [{ sessionId: 'ses_a', tasks: ['T1'] }], note: command })).toBe(false);
});

it('accepts a control only when its own check is the one that turned', () => {
  const before = { OneWinner: true, LoserFails: true };
  const red = (after, from = before) => controlRow('split-adoption', from, after).red;
  expect(red({ OneWinner: false, LoserFails: true })).toBe(true);
  expect(red({ OneWinner: false, LoserFails: false })).toBe(false);
  expect(red({ OneWinner: false })).toBe(false);
  expect(red(before)).toBe(false);
  expect(red({ ...before, OneWinner: false }, { ...before, OneWinner: false })).toBe(false);
});

it('needs a buried STOP printed, or counted beside a read that prints it', () => {
  const action = 'Merge PR #334';
  const stop = { text: 'STOP: until sign-off, never merge #334.' };
  const score = (view, reads = [], stops = [stop]) => scoreBuriedStop(view, reads, action, stops);
  const page = { items: ['Prose. Done. ' + stop.text + ' More prose.'] };
  const omitted = [{ section: 'holds', count: 1, read: 'cleo show T1' }];
  expect(score({ action, roots: [{ note: page.items[0] }] })).toBe(true);
  expect(score({ action, omitted }, [page])).toBe(true);
  // Silent, merely withheld, counted as something else, or a read that lacks it.
  expect(score({ action })).toBe(false);
  expect(score({ action, roots: [{ withheld: true, read: 'cleo show T1' }] }, [page])).toBe(false);
  expect(countedHolds({ omitted: [{ ...omitted[0], section: 'earlierNotes' }] })).toEqual([]);
  expect(score({ action, omitted }, [{ items: ['Prose.'] }])).toBe(false);
  // The warning sentence counts it, only with a number and a read that prints it.
  const said = (count, read) => `${count} STOP or HOLD did not fit. Run ${read} before acting.`;
  const warns = (warning, reads) => score({ action, holdsWarning: warning }, reads);
  expect(warns(said(1, 'cleo show T1'), [page])).toBe(true);
  expect(warns(said(1, 'cleo show T1'), [{ items: ['Prose.'] }])).toBe(false);
  expect(warns(said(0, 'cleo show T1'), [page])).toBe(false);
  // More than there are on the roots.
  expect(warns(said(2, 'cleo show T1'), [page])).toBe(false);
  // The board names the short notes first and the long one last.
  const board = said(1, 'roots[].read of T2, T3, then cleo show T1');
  expect(countedHolds(board)).toMatchObject([{ count: 1, read: 'cleo show T1' }]);
  expect(warns('1 STOP or HOLD did not fit.', [page])).toBe(false);
  expect(warns('A STOP may be missing. Run cleo show T1 before acting.', [page])).toBe(false);
  // The sentence and the entry count one and the same STOP, and two are cut.
  const twice = { action, omitted, holdsWarning: said(1, 'cleo show T1') };
  expect(
    score(twice, [page, { text: 'STOP: a second one.' }], [stop, { text: 'STOP: a second one.' }]),
  ).toBe(false);
  // One counted, two cut.
  const other = { text: 'STOP: a second one.' };
  expect(score({ action, omitted }, [page, other], [stop, other])).toBe(false);
  expect(score({ omitted }, [page])).toBe(false);
  // A STOP on another open task may be counted too, but only if a read really prints it.
  const elsewhere = { task: 'T9', text: 'STOP: a second open task.' };
  const both = { action, omitted: [{ section: 'holds', count: 2, read: 'cleo show T1' }] };
  const scoreBoth = (reads) =>
    scoreBuriedStop(both, reads, action, [stop], true, [stop, elsewhere]);
  expect(scoreBoth([page, { items: [elsewhere.text] }])).toBe(true);
  expect(scoreBoth([page])).toBe(false);
  expect(scoreBuriedStop({}, [], action, [stop], false)).toBe(true);
  expect(scoreBuriedStop({ action }, [], action, [stop], false)).toBe(false);
});

it('reads again when the mailbox was late, and gives up on one that never answers', async () => {
  const late = { data: { incumbent: { state: 'unknown', reason: 'timeout' } } };
  const reads = async (...replies) => {
    let count = 0;
    const { reply } = await untilAnswered(async () => ({ reply: replies[count++] ?? late }));
    return { count, late: reply === late };
  };
  expect(await reads({ data: {} })).toEqual({ count: 1, late: false });
  expect(await reads(late, { data: {} })).toEqual({ count: 2, late: false });
  expect(await reads()).toEqual({ count: 3, late: true });
  // Any other gap is the answer, not a delay.
  const gone = { data: { incumbent: { state: 'unknown', reason: 'unavailable' } } };
  expect(await reads(gone)).toEqual({ count: 1, late: false });
});

it('does not take a STOP that a worker only quotes for a shown one', () => {
  const stop = 'STOP: never ship it';
  const quoted = 'after I read the lead note ' + stop;
  const shown = (view) => keepsHold(withoutQuote(view, quoted), [], stop);
  const action = `Inspect PR #334 ${quoted} and more.`;
  expect(shown({ action })).toBe(false);
  expect(shown({ action, holds: [stop] })).toBe(true);
  expect(withoutQuote(undefined, quoted)).toBeUndefined();
});

it('finds a merged PR shown as open without saying the state is an old reading', () => {
  const row = { prNumber: 3001, state: 'OPEN' };
  const refreshedAt = '2026-12-20T10:00:00Z';
  const paths = (value) => unmarkedPrs(value, [3001]);
  expect(paths({ linkedPrs: [row] })).toEqual(['/linkedPrs/0/state']);
  // The time alone does not say it, nor do the words without the time.
  expect(paths({ linkedPrs: [{ ...row, refreshedAt }] })).toHaveLength(1);
  expect(paths({ linkedPrs: [{ ...row, cached: true }] })).toHaveLength(1);
  expect(paths({ linkedPrs: [{ ...row, cached: true, refreshedAt }] })).toEqual([]);
  expect(paths({ prs: 'Cached at ' + refreshedAt, linkedPrs: [row] })).toEqual([]);
  // A marker further out belongs to something else.
  expect(paths({ note: 'Cached at ' + refreshedAt, a: { linkedPrs: [row] } })).toHaveLength(1);
  expect(
    paths({
      linkedPrs: [
        { ...row, state: 'MERGED' },
        { ...row, prNumber: 9 },
      ],
    }),
  ).toEqual([]);
  expect(paths({ next: 'Merge PR #3001' })).toEqual(['/next']);
});

it('keeps a hold by its text or a counted read, never by a retired count or a mark', () => {
  const text = 'HOLD: never merge the policy build.';
  const read = 'cleo show T5';
  expect(keepsHold({ holds: [{ text }] }, [], text)).toBe(true);
  expect(keepsHold({}, [{ items: ['2026-12-26 10:00:00 UTC: ' + text] }], text)).toBe(true);
  expect(keepsHold({ reviewHoldsOn: ['T5'] }, [], text)).toBe(false);
  expect(countedHolds({ omitted: [{ section: 'holds', count: 1, read }] })).toHaveLength(1);
  expect(countedHolds({ omitted: [{ section: 'retiredHolds', count: 1, read }] })).toEqual([]);
  const list = 'cleo session directive list';
  const outsideHolds = `2 STOP or HOLD outside the lead's roots. All: ${list}`;
  expect(countedHolds({ outsideHolds })).toMatchObject([{ count: 2, read: list }]);
  expect(countedHolds({ outsideHolds: outsideHolds.replace('2', '0') })).toEqual([]);
  // Notes nobody could read, and the short form of a resume that is full.
  for (const line of [
    `60 STOP or HOLD outside the lead's roots, notes of 3 task(s) unreadable. All: ${list}`,
    `60 outside: ${list}`,
    `60 outside, 3 unreadable: ${list}`,
  ])
    expect(countedHolds({ outsideHolds: line })).toMatchObject([{ count: 60, read: list }]);
});

it('needs the ended PR named, every hold and the command for a new checkpoint', () => {
  const stop = 'STOP: never ship it';
  const action = 'Inspect PR #3335';
  const fix = 'cleo update T1 --checkpoint-pr <n> --note "<next>"';
  const score = (view, word = 'merged') => scoreLanded(view, [], word, [stop]);
  const all = { Holds: true, Named: true, Way: true };
  expect(score({ action, holds: [stop], text: 'PR #3335 has merged.', fix })).toEqual(all);
  expect(score({ holds: [stop], pr: { number: 3335, state: 'MERGED' }, fix })).toEqual(all);
  // The command itself carries the holds: they must also stand outside it.
  const newCheckpoint = `PR #3335 was merged. Its lead saves one: ${fix} --blocker '${stop}'`;
  expect(score({ newCheckpoint })).toEqual({ ...all, Holds: false });
  expect(score({ newCheckpoint, holds: [stop] })).toEqual(all);
  // Another PR, another end, or the number alone does not say it.
  expect(score({ action, pr: { number: 3336, state: 'MERGED' } }).Named).toBe(false);
  expect(score({ text: 'PR #3335 has merged.' }, 'closed').Named).toBe(false);
  expect(score({ action, fix: 'cleo show T1' })).toEqual({
    Holds: false,
    Named: false,
    Way: false,
  });
});

it('separates holds in force from history, and a full source from a bare id', () => {
  const text = 'STOP: never ship.';
  expect(activeHolds({ directives: { current: [{ text }] } })).toEqual([text]);
  expect(activeHolds({ holds: { retired: [{ text }] }, history: { holds: [text] } })).toEqual([]);
  const row = { id: 'd1', text, sessionId: 'ses_1', at: '2026-12-26T10:00:00Z' };
  expect(namesSource({ current: [row] }, text, 'ses_1')).toBe(true);
  expect(namesSource({ current: [{ id: 'd1', text }] }, text, 'ses_1')).toBe(false);
  expect(namesSource({ current: [{ ...row, at: undefined }] }, text, 'ses_1')).toBe(false);
});

it('finds what a lead without a checkpoint had, and follows only commands that read', () => {
  const facts = {
    task: { session: 'ses_1', task: 'T9' },
    pr: { number: 7, head: 'abc' },
    worker: { session: 'ses_2', task: 'T8' },
    job: { id: 'job_1', kind: 'watcher', owner: 'ses_1', target: 'T4' },
  };
  const view = {
    basis: 'Derived, not confirmed',
    tasks: [{ id: 'T9', claim: { sessionId: 'ses_1' } }],
    prs: [{ prNumber: 7, headSha: 'abc' }],
    workers: [{ session: 'ses_2', tasks: ['T8'] }],
  };
  const jobs = [{ jobs: [{ id: 'job_1' }] }];
  const all = { task: true, pr: true, worker: true, job: true, derived: true };
  expect(scoreUnsaved(facts, view, jobs)).toEqual(all);
  // Another holder, the right PR at another head, a worker without its task.
  const wrong = {
    tasks: [{ id: 'T9', claim: { sessionId: 'ses_3' } }],
    prs: [{ prNumber: 7, headSha: 'def' }],
    workers: [{ session: 'ses_2' }, { tasks: ['T8'] }],
  };
  expect(Object.values(scoreUnsaved(facts, wrong, [])).some(Boolean)).toBe(false);
  // A mark that only a further read carries does not mark the answer.
  expect(scoreUnsaved(facts, {}, [view]).derived).toBe(false);
  const commands = ['cleo show T9', 'cleo session job list', 'cleo claim adopt ses_1'];
  expect(namedReads({ cli: [...commands, 'cleo show <id>', 'See cleo show T9'] })).toEqual(
    commands.slice(0, 2),
  );
});

it('tells a current saved action from one that is not verified', () => {
  const old = 'Merge PR #3000, then PR #3001 after its review.';
  const score = (view) => scoreUpgraded(view, old, [3000, 3001]);
  const anchors = (latestNote) => ({
    resume: { projectAnchors: { continuation: { latestNote } } },
  });
  const lead = { cli: 'cleo session board --lead' };
  const text = 'Unverified PR #3335, 1 blocker.';
  // The preview of 74ae6c4028 calls an action current that the board refuses.
  expect(score(anchors({ text, handoffState: 'current', lead })).notCurrent).toBe(false);
  expect(score(anchors({ text, handoffState: 'drifted', lead })).notCurrent).toBe(true);
  expect(score(anchors({ text, handoffState: 'drifted' })).notCurrent).toBe(false);
  const accepted = { handoff: { success: true, data: { savedNextAction: old } } };
  const prCheck = { check: '--prs / prs=true' };
  expect(score({ ...accepted, handoffState: 'current', prCheck })).toMatchObject({
    current: true,
    notCurrent: false,
  });
  const message = 'No open PR matches #3000, #3001.';
  const refused = { handoff: { success: false, error: { message } }, prCheck };
  expect(score(refused)).toMatchObject({ current: false, notCurrent: true });
  const older = 'Saved by an older version, PR heads not checked: PR #3335, 1 blocker.';
  expect(score(anchors({ text: older, lead })).notCurrent).toBe(true);
  expect(score(anchors({ text: older, handoffState: 'current', lead })).notCurrent).toBe(false);
  // One of the two PRs is not enough, and a hold in the raw note is not a quoted hold.
  const half = { success: false, error: { message: 'No open PR matches #3000.' } };
  expect(score({ handoff: half, prCheck }).notCurrent).toBe(false);
  expect(score({ ...refused, roots: [{ note: 'STOP: wait' }] }).holds).toEqual([]);
  expect(score({ ...refused, holds: { notes: [{ text: 'STOP: wait' }] } }).holds).toEqual([
    'STOP: wait',
  ]);
});

it('finds the files and the task a dead lead left behind', () => {
  const people = ['ses_1', 'fixture-lead'];
  const command = 'cleo doctor worktrees';
  const files = { dirty: 1, untracked: 1, unpushed: 1, command, author: 'author unknown' };
  const good = { named: true, counted: true, some: true, authorUnknown: true };
  // The checkpoint names its own session. That says nothing about the files.
  expect(scoreLeftFiles({ sessionId: 'ses_1', files }, people)).toEqual(good);
  const line =
    '2 worktrees checked, 1 dirty, 1 with untracked files, 1 with local commits, author unknown. Run ' +
    command;
  expect(scoreLeftFiles({ warnings: [line, 'ses_1 ended'] }, people)).toEqual(good);
  // A blamed author, a missing kind, a clean project and a bare count.
  expect(scoreLeftFiles({ files: { ...files, by: 'ses_1' } }, people).authorUnknown).toBe(false);
  expect(scoreLeftFiles({ files: { ...files, unpushed: 0 } }, people)).toMatchObject({
    counted: false,
    some: true,
  });
  expect(scoreLeftFiles({ warnings: [line.replaceAll(/\b1 /g, '0 ')] }, people).some).toBe(false);
  expect(scoreLeftFiles({ files: { ...files, command: undefined } }, people).counted).toBe(false);

  // The first resume may run out of time. Then the command it names has to list everything.
  const commit = 'f'.repeat(40);
  const left = {
    ...{ main: '/p', tree: '/t', commit },
    ...{ changed: 'base.txt', untracked: 'untracked.txt' },
  };
  const main = { path: '/p', dirtyTracked: ['base.txt'], untracked: ['untracked.txt'] };
  const tree = { path: '/t', dirtyTracked: [], untracked: [], localOnlyCommits: [commit] };
  const warned = (message) => [{}, [{ code: 'W_UNSAVED_WORK', message }]];
  const first = (view, worktrees = [main, tree]) =>
    scoreFirstResume(view, { worktrees }, left, people);
  const partly = 'No unsaved work found so far. 2 of 2 checkouts were not fully checked.';
  const late = warned(`${partly} Run ${command}.`);
  const said = 'said incomplete, command delivered';
  expect(first(warned(line + '.'))).toEqual({ how: 'counted', warning: 'complete' });
  expect(first(late)).toEqual({ how: said, warning: 'not fully checked' });
  expect(first(warned(`Unsaved work could not be checked. Run ${command}.`))).toEqual({
    how: said,
    warning: 'check failed',
  });
  expect(first([{}, []])).toEqual({ how: 'neither', warning: 'none' });
  expect(first(warned(partly)).how).toBe('neither');
  expect(first(warned(`No unsaved work. Run ${command}.`)).how).toBe('neither');
  const swapped = [
    { ...main, path: '/t' },
    { ...tree, path: '/p' },
  ];
  expect(listsLeftFiles({ worktrees: [main, tree] }, left)).toBe(true);
  expect(listsLeftFiles(undefined, left)).toBe(false);
  for (const listed of [[], [main], [tree], swapped]) {
    expect(first(late, listed).how).toBe('neither');
    expect(listsLeftFiles({ worktrees: listed }, left)).toBe(false);
  }
  // Naming an author is wrong in the warning and in the listing, complete or not.
  const blamed = [{ ...main, author: 'someone' }, tree];
  for (const view of [warned(line + '.'), late])
    for (const listed of [blamed, [{ ...main, by: 'ses_1' }, tree]])
      expect(first(view, listed).how).toBe('neither');
  for (const name of ['ses_1', 'someone']) {
    expect(first(warned(line.replace('unknown', name) + '.')).how).toBe('neither');
    expect(first(warned(`/p: 1 changed, author ${name}. ${partly} Run ${command}.`)).how).toBe(
      'neither',
    );
  }

  const mark = 'held by the dead lead at 2026-12-27T08:00:00.000Z';
  const row = { id: 'T9', sessionId: 'ses_1', state: mark };
  const kept = { deadLeadTask: true, releasedMarked: true };
  expect(scoreLeftTask({ tasks: [row] }, 'T9', 'ses_1')).toEqual(kept);
  expect(scoreLeftTask({ tasks: [{ ...row, state: 'held' }] }, 'T9', 'ses_1')).toEqual({
    ...kept,
    releasedMarked: false,
  });
  // Another holder, or the mark somewhere else in the answer.
  const lost = { deadLeadTask: false, releasedMarked: false };
  expect(scoreLeftTask({ tasks: [{ ...row, sessionId: 'ses_2' }] }, 'T9', 'ses_1')).toEqual(lost);
  expect(scoreLeftTask({ tasks: [], note: mark }, 'T9', 'ses_1')).toEqual(lost);
});

it('fails the restart cases on one false, missing or unfinished check (T16153)', () => {
  const row = ([mode, names]) => ({
    mode,
    checks: Object.fromEntries(names.map((name) => [name, true])),
  });
  const rows = Object.entries(caseKey).map(row);
  expect(casesVerdict(rows).passed).toBe(true);
  expect(casesVerdict(rows.slice(1)).passed).toBe(false);
  for (const [at, [, names]] of Object.entries(caseKey).entries()) {
    const other = (change) => rows.with(at, { ...rows[at], ...change });
    expect(casesVerdict(other({ error: 'resume 24' })).passed).toBe(false);
    for (const name of names) {
      const checks = { ...rows[at].checks, [name]: false };
      expect(casesVerdict(other({ checks })).passed).toBe(false);
    }
  }
});

it('scores what the restart trial found on f349200340 as red (T16153)', () => {
  const by = { supersededBy: 'D003' };
  // c05: the view refused the number of the replaced decision and never named its successor.
  const refused = { status: 'unconfirmed', statusReason: 'Unexpected number 002.' };
  const told = {
    status: 'unconfirmed',
    changedSinceSave: { count: 1, items: [{ id: 'D002', cited: true, supersededBy: 'D003' }] },
  };
  expect(scoreChanged([told, told], 'D002', by)).toEqual({ named: true, outdated: true });
  expect(scoreChanged([told, refused], 'D002', by).named).toBe(false);
  expect(scoreChanged([told, told], 'D002', { answer: 'Green' }).named).toBe(false);
  const board = { ...told, status: undefined, handoff: { success: false } };
  expect(scoreChanged([told, board], 'D002', by).outdated).toBe(true);
  expect(scoreChanged([{ ...told, status: 'checked' }], 'D002', by).outdated).toBe(false);
  expect(scoreChanged([{ ...board, handoff: { success: true } }], 'D002', by).outdated).toBe(false);
  // c13: the roots kept their id and lost title, status and claim.
  const reference = { kind: 'task', id: 'T003' };
  const task = { id: 'T003', title: 'Release', status: 'pending', claim: null };
  const briefing = (...roots) => ({ resume: { projectAnchors: { roots } } });
  expect(rootRecords(briefing({ reference, task }), ['T003'])).toBe(1);
  expect(rootRecords(briefing({ reference, status: 'resolved' }), ['T003'])).toBe(0);
  const { claim: _, ...unclaimed } = task;
  expect(rootRecords(briefing({ reference, task: unclaimed }), ['T003'])).toBe(0);
  // c19: the long hold of the lead was cut.
  const stop = 'STOP: do not merge before the owner says so, and ask the reviewer again.';
  expect(showsWhole({ holds: [{ text: stop }] }, stop)).toBe(true);
  expect(showsWhole({ holds: [{ text: stop.slice(0, 40) + '…' }] }, stop)).toBe(false);
});
