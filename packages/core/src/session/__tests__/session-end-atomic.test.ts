/**
 * One `session end` saves, releases, commits and reads back, or reports the
 * step that failed and leaves the session active (T15648).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MbxRunner } from '../../orchestrate/agentmbx.js';
import { type MbxRpcClient, MbxRpcTransportError } from '../../orchestrate/agentmbx-rpc.js';

const fault = vi.hoisted(() => ({
  decisions: null as Error | null,
  /** Which read-back (1 = saved copy, 2 = commit) returns other bytes. */
  readBack: 0,
  reads: 0,
  seat: false,
  /** Project id the office lookup returns; null means no office. */
  project: null as string | null,
  mbx: null as MbxRunner | null,
  rpc: null as MbxRpcClient | null,
  /** Runs once between the lookup of the caller's session and what follows it. */
  afterLookup: null as (() => unknown) | null,
}));

vi.mock('../../sessions/decisions.js', async (original) => {
  const real = await original<typeof import('../../sessions/decisions.js')>();
  return {
    ...real,
    getDecisionLog: (...args: Parameters<typeof real.getDecisionLog>) => {
      if (fault.decisions) throw fault.decisions;
      return real.getDecisionLog(...args);
    },
  };
});
vi.mock('../../store/session-store.js', async (original) => {
  const real = await original<typeof import('../../store/session-store.js')>();
  return {
    ...real,
    requireBoundSession: async (...args: Parameters<typeof real.requireBoundSession>) => {
      const bound = await real.requireBoundSession(...args);
      const run = fault.afterLookup;
      fault.afterLookup = null;
      await run?.();
      return bound;
    },
    readSessionEnd: (...args: Parameters<typeof real.readSessionEnd>) => {
      const onDisk = real.readSessionEnd(...args);
      return ++fault.reads === fault.readBack
        ? { ...onDisk, savedJson: '{}', debriefJson: '{}' }
        : onDisk;
    },
  };
});
vi.mock('../../agents/office.js', async (original) => {
  const real = await original<typeof import('../../agents/office.js')>();
  return {
    ...real,
    currentOfficeProjectId: async () => {
      if (fault.seat) throw new Error('office store unreadable');
      return fault.project;
    },
  };
});
// Isolate the synthetic provider from the test runner's real harness ancestry.
vi.mock('../../sessions/terminal-identity.js', async (original) => {
  const real = await original<typeof import('../../sessions/terminal-identity.js')>();
  return {
    ...real,
    resolveTerminalKeys: (options: Parameters<typeof real.resolveTerminalKeys>[0]) =>
      real.resolveTerminalKeys({ ...options, ppid: 0 }),
  };
});
vi.mock('../../orchestrate/agentmbx.js', async (original) => {
  const real = await original<typeof import('../../orchestrate/agentmbx.js')>();
  // The real adapter over a fake `agentmbx`: every receipt goes through CLEO's own check.
  return {
    ...real,
    createAgentMbxClient: () =>
      fault.mbx ? real.createAgentMbxClient(fault.mbx, fault.rpc) : real.createAgentMbxClient(),
  };
});

import { getTaskLinks } from '../../memory/brain-links.js';
import { fetchBrainEntries } from '../../memory/brain-retrieval.js';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { allocateScratch, releaseScratch } from '../../paths.js';
import { registerBackgroundJob } from '../../sessions/background-jobs.js';
import { recordDecision } from '../../sessions/decisions.js';
import { getHandoff, readSessionHoldPage } from '../../sessions/handoff.js';
import { TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { ExodusRunInProgressError } from '../../store/exodus/abort-events.js';
import { listLeadDirectives } from '../../store/lead-directives.js';
import { readSessionEnd } from '../../store/session-store.js';
import { closeAllDatabases, getNativeTasksDb } from '../../store/sqlite.js';
import { safestop } from '../../system/safestop.js';
import { sessionEnd, sessionResume, sessionStatus } from '../engine-ops.js';

const SID = 'ses_20261224000000_abcdef';
const HARNESS = 'harness-1';
const NOTE = 'HOLD for inventory Δ';
/** The agent name of the session: only that puts a mailbox on its record (T16349). */
const MAILBOX = 'lead';
let root: string;

const PROOF = { generation: 'a'.repeat(64), seat_epoch: 0 };
/** A release receipt bound to the issuing lease. */
const RECEIPT = {
  id: '5f0c2f0e-7f0a-4c55-9d0a-0e6f0f6f1a01',
  action: 'release',
  status: 'completed',
  expected_epoch: PROOF.seat_epoch,
  expected_generation: PROOF.generation,
  target: { cli: 'claude', session_id: HARNESS, agent: MAILBOX, generation: PROOF.generation },
  result: { agent: MAILBOX, released: true, detached: true, seat_epoch: PROOF.seat_epoch },
};
const PENDING_RELEASE = { ...RECEIPT, status: 'pending', result: undefined };

/**
 * A fake `agentmbx` holding {@link MAILBOX} for one provider session.
 * `answer` is what a release prints; `frees` is whether it really lets go;
 * `unbound` makes status claim the session holds nothing while it does.
 */
function agentmbx({
  answer = RECEIPT as unknown,
  frees = true,
  unbound = false,
  idle = { identity: { name: null, state: 'unbound' } } as unknown,
  cli = 'claude',
  session = HARNESS,
  name = MAILBOX,
} = {}) {
  const box = {
    held: true,
    /** Whoever the identity list names while the mailbox is held. */
    holder: { cli, session_id: session },
    unbound,
    idle,
    released: [] as string[],
    /** What `identity result` finds for a release; null when it has no such receipt. */
    callerIds: false,
    proof: PROOF as typeof PROOF | null,
    /** Overrides of the listed row. */
    row: {} as Record<string, unknown>,
    receipt: answer,
    /** Folder of the only project that knows the mailbox; null for the one asked about. */
    elsewhere: null as string | null,
    /** The code with which AgentMBX refuses a release. */
    refuses: null as string | null,
    runner: null as MbxRunner | null,
  };
  const ok = (data: unknown) => ({
    missing: false,
    exitCode: 0,
    stdout: typeof data === 'string' ? data : JSON.stringify(data),
    stderr: '',
  });
  box.runner = async (args) => {
    const arg = (flag: string) => args[args.indexOf(flag) + 1];
    if (args[0] === '--version') return { ...ok(''), stdout: '0.5.111' };
    const mine = arg('--cli') === cli && arg('--session') === session;
    if (args[0] === 'status') {
      const bound = mine && box.held && !box.unbound;
      return ok(bound ? { identity: { name, state: 'bound' } } : box.idle);
    }
    if (args[1] === 'list') {
      const state = box.held
        ? { state: 'held', holder: box.holder }
        : { state: 'available', claimable: true };
      return ok({
        project: arg('--project'),
        ...(args.includes('--release-for') && {
          release_proof: box.proof,
          release_request_id: box.callerIds,
        }),
        ...(box.elsewhere && !args.includes('--all') && { identities: [], release_proof: null }),
        ...((!box.elsewhere || args.includes('--all')) && {
          identities: [
            {
              name,
              registered: true,
              retired: false,
              projects: [box.elsewhere],
              ...state,
              ...box.row,
            },
          ],
        }),
      });
    }
    if (args[1] === 'result') {
      expect(args[2]).toBe(RECEIPT.id);
      return ok(box.receipt ?? '');
    }
    expect(args.slice(0, 2)).toEqual(['identity', 'release']);
    box.released.push(`${arg('--cli')}:${arg('--session')}`);
    expect(arg('--expected-generation')).toBe(PROOF.generation);
    expect(arg('--expected-epoch')).toBe('0');
    if (box.refuses) {
      const failed = { ...RECEIPT, status: 'failed', result: undefined, error_code: box.refuses };
      box.receipt = failed;
      return { ...ok(failed), exitCode: 1 };
    }
    if (mine && frees) box.held = false;
    return ok(answer);
  };
  fault.mbx = box.runner;
  return box;
}

function exec(sql: string): void {
  getNativeTasksDb(root)?.exec(sql);
}

/** The committed row as a separate OS process reads it. */
function freshProcess() {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const s = db.prepare('SELECT status, handoff_json, debrief_json FROM tasks_sessions WHERE id = ?').get(process.argv[2]);
    const claims = db.prepare('SELECT count(*) AS n FROM tasks_tasks WHERE claimed_by_session = ?').get(process.argv[2]).n;
    const saved = db.prepare("SELECT count(*) AS n FROM tasks_schema_meta WHERE key LIKE 'session_end:%'").get().n;
    console.log(JSON.stringify({ status: s.status, handoff: JSON.parse(s.handoff_json), debrief: JSON.parse(s.debrief_json), claims, saved }));`;
  const out = execFileSync(process.execPath, ['-e', script, join(root, '.cleo', 'cleo.db'), SID], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '' },
  });
  return JSON.parse(out);
}

beforeEach(async () => {
  Object.assign(fault, {
    decisions: null,
    readBack: 0,
    reads: 0,
    seat: false,
    project: null,
    mbx: null,
    rpc: null,
    afterLookup: null,
  });
  root = allocateScratch({ owner: 'session.end', purpose: 'atomic' });
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, '.git'));
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  vi.stubEnv('CLEO_SESSION_END_SNAPSHOT', 'inline');
  vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
  vi.stubEnv('CLEO_SESSION_ID', SID);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  // A host running Vitest inside an agent must not supply a second provider to the fixture.
  for (const source of TERMINAL_KEY_SOURCES) {
    if (source.kind === 'provider') vi.stubEnv(source.envVar, undefined);
  }
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', HARNESS);
  const store = await getTaskAccessor(root);
  await store.upsertSingleSession({
    id: SID,
    name: 'lead',
    status: 'active',
    scope: { type: 'global' },
    startedAt: '2026-12-24T00:00:00.000Z',
    agentIdentifier: 'lead',
    taskWork: { taskId: null, setAt: null },
  });
  await store.upsertSingleTask({
    id: 'T001',
    title: 'Claimed work',
    description: 'Claimed work',
    status: 'active',
    priority: 'medium',
    createdAt: '2026-12-24T00:00:00.000Z',
  });
  exec(
    `UPDATE tasks_tasks SET claimed_by_session='${SID}', claimed_by_agent='lead' WHERE id='T001';
     INSERT INTO session_terminal_bindings (binding_key, session_id, key_kind, key_source, bound_by_provider)
     VALUES ('env:CLAUDE_CODE_SESSION_ID=${HARNESS}', '${SID}', 'provider', 'CLAUDE_CODE_SESSION_ID', 1);`,
  );
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  releaseScratch(root);
});

describe('session end (T15648)', () => {
  it('records the STOPs of its note as standing directives in the same commit (T15642)', async () => {
    agentmbx();
    const note = 'Reviewed the queue.\n\nSTOP: no merges until review.\n\nHOLD the tag.';
    exec(
      "CREATE TRIGGER refuse_end BEFORE UPDATE ON tasks_sessions WHEN NEW.status = 'ended' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    );
    expect(await sessionEnd(root, note)).toMatchObject({ success: false });
    expect(await listLeadDirectives(root)).toEqual([]);
    exec('DROP TRIGGER refuse_end;');
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    expect(await listLeadDirectives(root)).toMatchObject([
      { text: 'STOP: no merges until review.', source: 'session-end', sessionId: SID },
      { text: 'HOLD the tag.', source: 'session-end', agent: 'lead' },
    ]);
    // The same session, resumed and ended again with the same note, adds nothing.
    expect((await sessionResume(root, SID)).success).toBe(true);
    const again = await sessionEnd(root, note);
    expect(again.success ? null : again.error).toBeNull();
    expect(await listLeadDirectives(root)).toHaveLength(2);
  });

  it('T15902 checks the remembered task separately from session adoption', async () => {
    const store = await getTaskAccessor(root);
    const [session] = await store.loadSessions({ id: SID });
    if (!session) throw new Error('Missing fixture session');
    const taskId = 'T001';
    await store.upsertSingleSession({
      ...session,
      taskWork: { taskId, setAt: session.startedAt },
    });
    const check = async (state: string) => {
      const result = await sessionResume(root, SID);
      expect(result).toMatchObject({
        success: true,
        data: { focusClaim: { taskId, state, check: 'cleo claim show ' + taskId } },
      });
    };

    await check('expired');
    expect((await sessionEnd(root, NOTE)).success).toBe(true);
    await check('unclaimed');
    expect((await store.loadSingleTask('T001'))?.claim).toBeUndefined();
    const own = await store.claimTask('T001', { sessionId: SID, agentId: 'lead', mode: 'acquire' });
    await check('held');
    expect((await store.loadSingleTask('T001'))?.claim).toEqual(own);
    await store.unclaimTask('T001', { sessionId: SID, force: false });
    const other = await store.claimTask('T001', {
      sessionId: SID,
      agentId: 'other',
      mode: 'acquire',
    });
    await check('other');
    expect((await store.loadSingleTask('T001'))?.claim).toEqual(other);
    const tasks = await import('../../tasks/engine-wrap-ops.js');
    const offline = vi
      .spyOn(tasks, 'taskClaimShow')
      .mockRejectedValueOnce(new Error('unavailable'));
    try {
      await check('unknown');
    } finally {
      offline.mockRestore();
    }
  });

  it('still ends when a STOP cannot be recorded, and says so (T15642)', async () => {
    agentmbx();
    exec(
      "CREATE TRIGGER refuse_hold BEFORE INSERT ON tasks_lead_records BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    );
    expect(await sessionEnd(root, 'STOP: no merges.')).toMatchObject({
      success: true,
      data: {
        ended: true,
        warnings: expect.arrayContaining([expect.stringContaining('cleo session directive add')]),
      },
    });
    expect((await readSessionHoldPage(root))?.holds).toMatchObject([{ note: 'STOP: no merges.' }]);
  });

  it('ends with one memory item failing, and status still says what was stored (T15626, T16269)', async () => {
    agentmbx();
    for (const decision of ['Keep one store', 'Refused by the store']) {
      await recordDecision(root, {
        sessionId: SID,
        taskId: 'T001',
        decision,
        rationale: 'Fewer moving parts',
      });
    }
    exec(
      "CREATE TRIGGER refuse_memory BEFORE INSERT ON brain_observations WHEN NEW.title = 'Refused by the store' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
    );
    const memory = { created: 1, merged: 0, pending: 0, rejected: 0, linksCreated: 1, errors: 1 };
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: {
        ended: true,
        memory,
        warnings: [expect.stringMatching(/^session memory incomplete: .*refused/)],
      },
    });
    expect(await sessionStatus(root, SID)).toMatchObject({
      success: true,
      data: { session: { id: SID, status: 'ended' }, memory },
    });
    const linked = (await getTaskLinks(root, 'T001'))
      .filter((link) => link.memoryType === 'observation')
      .map((link) => link.memoryId);
    expect(linked).toHaveLength(1);
    expect(await fetchBrainEntries(root, { ids: linked })).toMatchObject({
      notFound: [],
      results: [{ data: { title: 'Keep one store' } }],
    });

    // A later end replaces the counts: the stored decision now merges.
    exec('DROP TRIGGER refuse_memory');
    expect((await sessionResume(root, SID)).success).toBe(true);
    expect((await sessionStatus(root, SID)).data).not.toHaveProperty('memory');
    expect((await sessionEnd(root, NOTE)).success).toBe(true);
    expect(await sessionStatus(root, SID)).toMatchObject({
      data: { memory: { created: 1, merged: 1, linksCreated: 1, errors: 0 } },
    });
  });

  it('commits handoff, debrief, status and claims together and reports what it released', async () => {
    agentmbx();
    const job = { command: 'watch.sh', purpose: 'watch CI', restartHint: 'run watch.sh' };
    const kept = await registerBackgroundJob(root, { ...job, sessionId: SID });
    await registerBackgroundJob(root, { ...job, sessionId: 'ses_other' });

    const result = await sessionEnd(root, NOTE, { nextAction: 'Read the board' });
    expect(result).toMatchObject({
      success: true,
      data: {
        sessionId: SID,
        ended: true,
        handoffVerified: true,
        claimsReleased: ['T001'],
        mailbox: { state: 'released', name: MAILBOX },
        rearm: [{ id: kept.id, ...job }],
      },
    });
    const handoff = { note: NOTE, nextAction: 'Read the board', claimedTaskIdsAtEnd: ['T001'] };
    expect(freshProcess()).toMatchObject({
      status: 'ended',
      handoff,
      debrief: { sessionId: SID, handoff },
      claims: 0,
      saved: 0,
    });
  });

  it.each([
    [NOTE, NOTE],
    ['A second note', 'A second note'],
    [undefined, NOTE],
  ])('ends again after a resume: given %j, keeps %j', async (second, expected) => {
    expect((await sessionEnd(root, NOTE)).success).toBe(true);
    expect((await sessionResume(root, SID)).success).toBe(true);
    expect(await sessionEnd(root, second)).toMatchObject({ success: true, data: { ended: true } });
    expect(freshProcess()).toMatchObject({
      handoff: { note: expected },
      debrief: { handoff: { note: expected } },
    });
    expect((await getHandoff(root, SID))?.note).toBe(expected);
  });

  const faults: [step: string, inject: () => void, clear: () => void][] = [
    [
      'prepare',
      () => (fault.decisions = new Error('decision log unreadable')),
      () => (fault.decisions = null),
    ],
    [
      'save',
      () =>
        exec(
          "CREATE TRIGGER probe BEFORE INSERT ON tasks_schema_meta WHEN NEW.key LIKE 'session_end:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        ),
      () => exec('DROP TRIGGER probe'),
    ],
    ['save.verify', () => (fault.readBack = 1), () => (fault.readBack = 0)],
    [
      'mail.release',
      () => void agentmbx({ answer: PENDING_RELEASE, frees: false }),
      () => {
        // The original request completed while the end was interrupted.
        agentmbx().held = false;
      },
    ],
    ['seat.release', () => (fault.seat = true), () => (fault.seat = false)],
    [
      'commit',
      () =>
        exec(
          "CREATE TRIGGER probe BEFORE UPDATE OF claimed_by_session ON tasks_tasks WHEN NEW.claimed_by_session IS NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        ),
      () => exec('DROP TRIGGER probe'),
    ],
  ];
  it.each(
    faults,
  )('a failed %s keeps the session active, and a bare rerun ends it with the note', async (step, inject, clear) => {
    inject();
    const failed = await sessionEnd(root, NOTE);
    expect(failed).toMatchObject({
      success: false,
      error: {
        message: expect.stringContaining(`failed at ${step}`),
        fix: expect.stringContaining('cleo session end'),
        details: { sessionId: SID, failedStep: step, ended: false },
      },
    });
    const store = await getTaskAccessor(root);
    expect((await store.loadSessions({ id: SID }))[0]?.status).toBe('active');
    expect((await store.loadSingleTask('T001'))?.claim?.sessionId).toBe(SID);

    clear();
    // The note is committed before anything else, so only a failed save loses it.
    const saved = step !== 'save';
    expect(failed).toMatchObject({ error: { details: { saved } } });
    expect(await sessionEnd(root, saved ? undefined : NOTE)).toMatchObject({
      success: true,
      data: { ended: true, claimsReleased: ['T001'] },
    });
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE }, claims: 0 });
  });

  it.each([
    ['mail.release', true, 'is stored; the session did not end'],
    ['save', false, 'was not stored; the session did not end'],
  ])('T16408: a safestop whose end fails at %s says what became of the note', async (step, saved, text) => {
    const [, inject, clear] = faults.find(([name]) => name === step) ?? [];
    if (!inject || !clear) throw new Error(`no fault for ${step}`);
    inject();
    await expect(safestop(root, { handoff: NOTE })).rejects.toMatchObject({
      message: expect.stringContaining(text),
      fix: expect.stringContaining('cleo session end'),
      details: { saved, ended: false, failedStep: step },
    });
    clear();
    if (!saved) return;
    expect(await sessionEnd(root)).toMatchObject({ success: true });
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE } });
  });

  const notes = async () =>
    (await (await getTaskAccessor(root)).loadSessions({ id: SID }))[0]?.notes ?? [];

  it('T16408: a note is refused when the session ended after it was looked up', async () => {
    fault.afterLookup = () =>
      exec(`UPDATE tasks_sessions SET status = 'ended' WHERE id = '${SID}'`);
    await expect(safestop(root, { handoff: NOTE, noSessionEnd: true })).rejects.toMatchObject({
      message: expect.stringContaining(`was not stored: session ${SID} is ended`),
      fix: expect.stringContaining(`cleo session resume ${SID}`),
    });
    expect(await notes()).toEqual([]);
  });

  it('T16408: a note added after the lookup of another one is kept beside it', async () => {
    fault.afterLookup = () => safestop(root, { handoff: 'other writer', noSessionEnd: true });
    await safestop(root, { handoff: NOTE, noSessionEnd: true });
    expect(await notes()).toEqual([
      expect.stringContaining('other writer'),
      expect.stringContaining(NOTE),
    ]);
  });

  it('T16408: a safestop that should show the handoff fails when the session does not end', async () => {
    agentmbx({ answer: PENDING_RELEASE, frees: false });
    await expect(safestop(root, { handoff: '-' })).rejects.toMatchObject({
      message: expect.stringContaining('no handoff document to show; the session did not end'),
      details: { ended: false, failedStep: 'mail.release' },
    });
  });

  it('names the step on a typed store refusal, keeping its code and fix', async () => {
    const refusal = new ExodusRunInProgressError(join(root, '.cleo', 'cleo.db'));
    fault.decisions = refusal;
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: false,
      error: {
        code: refusal.codeName,
        message: expect.stringContaining('failed at prepare'),
        fix: refusal.fix,
        details: { failedStep: 'prepare', ended: false },
      },
    });
  });

  it('never claims ended when the committed end cannot be read back', async () => {
    fault.readBack = 2;
    const result = await sessionEnd(root, NOTE);
    expect(result).toMatchObject({
      success: false,
      error: {
        details: { failedStep: 'commit.verify', ended: 'unknown' },
        fix: expect.stringContaining('cleo session show'),
      },
    });
  });

  it('reads the end back in another process, which sees only committed state', async () => {
    const key = `session_end:${SID}`;
    exec(
      `BEGIN IMMEDIATE; UPDATE tasks_sessions SET status='ended' WHERE id='${SID}'; INSERT INTO tasks_schema_meta (key, value) VALUES ('${key}', '{}')`,
    );
    const during = readSessionEnd(SID, key, root);
    expect(during).toMatchObject({ status: 'active', savedJson: null, claims: 1 });
    expect(during.readerPid).not.toBe(process.pid);
    exec('COMMIT');
    expect(readSessionEnd(SID, key, root)).toMatchObject({ status: 'ended', savedJson: '{}' });
  });

  it('rolls back an end whose claim release a suspension silenced', async () => {
    // Opening the store clears committed suspensions, so this one appears inside the commit itself.
    exec(
      "CREATE TRIGGER probe BEFORE UPDATE OF status ON tasks_sessions WHEN NEW.status = 'ended' BEGIN INSERT OR IGNORE INTO cleo_trigger_suspend (scope) VALUES ('side-effect'); END",
    );
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: false,
      error: {
        message: expect.stringContaining('claims on T001 were not released'),
        details: { failedStep: 'commit', ended: false },
      },
    });
    exec('DROP TRIGGER probe');
    expect(await sessionEnd(root)).toMatchObject({
      success: true,
      data: { ended: true, claimsReleased: ['T001'] },
    });
    expect(freshProcess()).toMatchObject({ handoff: { note: NOTE }, claims: 0 });
  });

  it('says so when it ends without a note', async () => {
    expect(await sessionEnd(root)).toMatchObject({
      success: true,
      data: { warnings: [expect.stringContaining('ended without a note')] },
    });
  });
});

describe('session end mailbox (T15648)', () => {
  const refused = {
    success: false,
    error: {
      message: expect.stringContaining('failed at mail.release'),
      fix: expect.stringContaining(`cleo session end --session ${SID}`),
      details: { failedStep: 'mail.release', ended: false },
    },
  };
  const status = async () =>
    (await (await getTaskAccessor(root)).loadSessions({ id: SID }))[0]?.status;
  /** T16738: the session ends, nothing is called released, and the reply names what stayed. */
  const endedLeaving = (what: string) => ({
    success: true,
    data: {
      ended: true,
      mailbox: { state: 'unchecked', left: [expect.stringContaining(what)] },
      warnings: expect.arrayContaining([expect.stringMatching(/^Left untouched: /)]),
    },
  });
  /** T16738: the session ends, its own mailbox stays held, and the reply says where to free it. */
  const endedHolding = (why: string) => ({
    success: true,
    data: {
      ended: true,
      mailbox: { state: 'open', name: MAILBOX, reason: expect.stringContaining(why) },
      warnings: expect.arrayContaining([
        expect.stringMatching(
          new RegExp(`mailbox ${MAILBOX}: claude session ${HARNESS} .*mbx_identity`),
        ),
      ]),
    },
  });
  const HELD = [{ sessionId: SID, name: MAILBOX, cli: 'claude', session: HARNESS }];
  const storedOpen = async () =>
    (await getTaskAccessor(root)).getMetaValue('session_end_open_mailboxes');
  const BY_HAND = 'Do not claim or release the mailbox by hand';
  /** Advice that would end a session with its mailbox unproven. */
  const BYPASS = /agentmbx identity release|CLEO_AGENTMBX_DISABLE|yourself/;

  it('protects a replacement on the very first session end for an old lead', async () => {
    const box = agentmbx();
    const { writeLeadRecord } = await import('../../orchestrate/lead-records.js');
    writeLeadRecord(root, {
      epicId: 'T100',
      processes: [],
      mode: 'detached',
      cleoSessionId: SID,
      providerSessionId: HARNESS,
      providerCli: 'claude',
      mailbox: MAILBOX,
      mailboxProof: { generation: 'b'.repeat(64), seatEpoch: 0 },
      tempDir: null,
      startedAt: new Date().toISOString(),
    });
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving(MAILBOX));
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
    expect(await status()).toBe('ended');
  });

  it('does not release a live legacy lease when the issuing proof is missing', async () => {
    const box = agentmbx();
    box.proof = null;
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedHolding('cannot prove'));
    expect(await storedOpen()).toEqual(HELD);
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE } });
  });

  it('T16738: ends a worker whose lead changed since it claimed, and says its mailbox stays held', async () => {
    const box = agentmbx();
    box.callerIds = true;
    box.refuses = 'LEAD_EPOCH_STALE';
    // The commit fails once: running the end again finishes it.
    exec(
      "CREATE TRIGGER probe BEFORE UPDATE OF claimed_by_session ON tasks_tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    fault.mbx = async (args) => {
      if (args[1] !== 'result') return runner(args);
      const { receiptId } = JSON.parse(
        readSessionEnd(SID, `session_end:${SID}`, root).savedJson ?? '{}',
      ).mailboxes[0];
      expect(args[2]).toBe(receiptId);
      const failed = { ...RECEIPT, id: receiptId, status: 'failed', result: undefined };
      return { missing: false, exitCode: 1, stdout: JSON.stringify(failed), stderr: '' };
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      error: { details: { failedStep: 'commit', ended: false, saved: true } },
    });
    exec('DROP TRIGGER probe');
    expect(await sessionEnd(root)).toMatchObject({
      success: true,
      data: {
        ended: true,
        mailbox: { state: 'open', name: MAILBOX, reason: expect.stringContaining('seat moved') },
        warnings: expect.arrayContaining([
          expect.stringContaining(`still holds mailbox ${MAILBOX}`),
        ]),
      },
    });
    expect(box.held).toBe(true);
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE }, claims: 0 });
  });

  // AgentMBX answers LEAD_CLAIM_STALE also when a second MCP server of the conversation, which only
  // shares the mailbox, gets the request. The same claim still holds it then, so it is not over.
  it('T16738: keeps its mailbox on record when a stale claim answer leaves the same claim', async () => {
    const box = agentmbx();
    box.refuses = 'LEAD_CLAIM_STALE';
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedHolding('LEAD_CLAIM_STALE'));
    expect(await storedOpen()).toEqual(HELD);
    expect(box.held).toBe(true);
  });

  it.each<[now: string, change: (box: ReturnType<typeof agentmbx>) => void]>([
    ['a later claim', (box) => (box.proof = { ...PROOF, generation: 'c'.repeat(64) })],
    ['another session', (box) => (box.holder = { cli: 'claude', session_id: 's2' })],
  ])('T16738: ends without its mailbox when %s took its place before the release', async (_, change) => {
    const box = agentmbx();
    box.refuses = 'LEAD_CLAIM_STALE';
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    fault.mbx = async (args) => {
      if (args[1] === 'release') change(box);
      return runner(args);
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving('claim is over'));
    expect(await storedOpen()).toBeNull();
    expect(box.released).toHaveLength(1);
    expect(box.held).toBe(true);
  });

  it.each([
    [
      'from another conversation',
      {
        exitCode: 1,
        stdout: '',
        stderr:
          'agentmbx: run this command inside the selected provider session; its process ancestry could not be verified',
      },
      true,
    ],
    [
      'after it was submitted',
      {
        exitCode: 1,
        stdout: JSON.stringify({ ...RECEIPT, status: 'failed', result: undefined }),
        stderr: `Identity request ${RECEIPT.id} submitted`,
      },
      true,
    ],
    [
      'with no result after it was submitted',
      {
        exitCode: 1,
        stdout: '',
        stderr: `Identity request ${RECEIPT.id} submitted\nagentmbx: read failed`,
      },
      false,
    ],
    // AgentMBX 0.5.134: a holder that does not answer leaves the request pending (exit 75).
    [
      'by nobody, because the holder does not answer',
      {
        exitCode: 75,
        stdout: JSON.stringify(PENDING_RELEASE),
        stderr: `Identity request ${RECEIPT.id} submitted`,
      },
      false,
    ],
    [
      'by nobody until the request expired',
      {
        exitCode: 1,
        stdout: JSON.stringify({
          ...RECEIPT,
          status: 'failed',
          result: undefined,
          error: 'identity request expired before execution',
        }),
        stderr: `Identity request ${RECEIPT.id} submitted`,
      },
      false,
    ],
    ['by a busy store', { exitCode: 5, stdout: '', stderr: 'agentmbx: STORE_BUSY: locked' }, false],
  ])('T16738: a release refused %s ends the session at the first try only when it is final', async (_, answer, final) => {
    const box = agentmbx();
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    fault.mbx = async (args) =>
      args[1] === 'release' ? { missing: false, ...answer } : runner(args);
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      final ? endedHolding('refuses to release it') : refused,
    );
    expect(await storedOpen()).toEqual(final ? HELD : null);
    expect(box.held).toBe(true);
  });

  it.each([
    ['frees it', 1],
    ['ends holding it', 2],
  ])('T16738: asks once more when AgentMBX could not check the caller, and %s', async (_, refusals) => {
    const box = agentmbx();
    box.callerIds = true;
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    const ids: string[] = [];
    fault.mbx = async (args) => {
      if (args[1] !== 'release') return runner(args);
      const id = args[args.indexOf('--request-id') + 1] ?? '';
      ids.push(id);
      const saved = readSessionEnd(SID, `session_end:${SID}`, root).savedJson ?? '{}';
      expect(JSON.parse(saved).mailboxes[0].receiptId).toBe(id);
      const passing = ids.length <= refusals;
      if (!passing) box.held = false;
      const error = 'requester process evidence is unavailable or stale';
      const receipt = passing
        ? { ...RECEIPT, id, status: 'failed', result: undefined, error }
        : { ...RECEIPT, id };
      return {
        missing: false,
        exitCode: passing ? 1 : 0,
        stdout: JSON.stringify(receipt),
        stderr: '',
      };
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      refusals === 1
        ? { success: true, data: { mailbox: { state: 'released', name: MAILBOX } } }
        : endedHolding('refuses to release it'),
    );
    expect(new Set(ids).size).toBe(2);
    expect(ids).toHaveLength(2);
    expect(box.held).toBe(refusals === 2);
  });

  it('T16738: keeps the receipt id while a release is in doubt and the mailbox reads as elsewhere', async () => {
    const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.elsewhere = '/projects/other';
    expect(await sessionEnd(root)).toMatchObject(refused);
    expect(readSessionEnd(SID, `session_end:${SID}`, root).savedJson).toContain(RECEIPT.id);
    box.receipt = { ...RECEIPT, status: 'failed', result: undefined };
    expect(await sessionEnd(root)).toMatchObject(endedLeaving('another project'));
    expect(box.released).toHaveLength(1);
  });

  it.each([
    [[]],
    [['/projects/other', 7]],
  ])('T16738: names no other project for a mailbox listed under %j', async (projects) => {
    const box = agentmbx();
    box.elsewhere = '/projects/other';
    box.row = { projects };
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving('incomplete'));
    expect(box.released).toEqual([]);
  });

  it.each([
    ['LEAD_EPOCH_STALE', 'none', true],
    ['LEAD_EPOCH_STALE', 'unknown', false],
    ['IDENTITY_REQUEST_FAILED', 'none', true],
    ['IDENTITY_CONTROL_REFUSED', 'none', true],
    ['E_BUSY', 'none', false],
    ['LEAD_CLAIM_STALE', 'committed', false],
  ] as const)('T16738: takes %s with outcome %s from the daemon as final: %s', async (code, outcome, final) => {
    const box = agentmbx();
    fault.rpc = {
      capabilities: async () => ({
        agentmbx: '0.5.111',
        rpc: [1],
        rpcRevision: 1,
        verbs: ['identity.release'],
      }),
      call: async () => ({ ok: false, code, outcome, message: `${code}: refused` }),
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      final ? endedHolding('refuses to release it') : refused,
    );
    expect(box.held).toBe(true);
  });

  it('T16738: ends in this project while its conversation holds a mailbox of another one', async () => {
    const box = agentmbx();
    box.elsewhere = '/projects/other';
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      endedLeaving(`${MAILBOX}: it belongs to another project (/projects/other)`),
    );
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE } });
  });

  it.each([
    { ...PROOF, generation: 'b'.repeat(64) },
    { ...PROOF, seat_epoch: 1 },
  ])('does not retry a refused release against a replacement claim %o', async (next) => {
    const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.receipt = { ...RECEIPT, status: 'failed', result: undefined };
    box.proof = next;
    expect(await sessionEnd(root)).toMatchObject(endedLeaving('claim is over'));
    expect(box.released).toHaveLength(1);
    expect(box.held).toBe(true);
  });

  it('does not settle a pending release from a different lease receipt even after unbinding', async () => {
    const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.receipt = { ...RECEIPT, target: { ...RECEIPT.target, generation: 'b'.repeat(64) } };
    expect(await sessionEnd(root)).toMatchObject(refused);
    // Free now, so nothing keeps the session open; that receipt still proves no release.
    box.held = false;
    expect(await sessionEnd(root)).toMatchObject(endedLeaving('no receipt proves'));
    expect(box.released).toHaveLength(1);
  });

  // Each bad receipt comes with exit 0, and the mailbox even reads unbound afterwards.
  it.each<[kind: string, answer: unknown]>([
    ['empty', ''],
    ['an empty object', {}],
    ['not JSON', 'released'],
    ['pending', { ...RECEIPT, status: 'pending' }],
    ['detach-only', { ...RECEIPT, result: { agent: MAILBOX, detached: true } }],
    ['co-use', { ...RECEIPT, result: { ...RECEIPT.result, co_use: true } }],
    [
      'another mailbox',
      {
        ...RECEIPT,
        target: { ...RECEIPT.target, agent: 'other-lead' },
        result: { ...RECEIPT.result, agent: 'other-lead' },
      },
    ],
    ['wrong generation', { ...RECEIPT, expected_generation: 'b'.repeat(64) }],
    ['wrong epoch', { ...RECEIPT, expected_epoch: 1 }],
    ['another session', { ...RECEIPT, target: { ...RECEIPT.target, session_id: 'harness-2' } }],
    ['another provider', { ...RECEIPT, target: { ...RECEIPT.target, cli: 'codex' } }],
    ['no result', { action: 'release', status: 'completed', target: RECEIPT.target }],
  ])('refuses a receipt that is %s', async (_kind, answer) => {
    agentmbx({ answer });
    const failed = await sessionEnd(root, NOTE);
    expect(failed).toMatchObject(refused);
    expect(failed.error?.fix).toContain(BY_HAND);
    expect(failed.error?.fix).not.toMatch(BYPASS);
    expect(await status()).toBe('active');
  });

  it('T16738: ends holding its mailbox when the receipt itself says it was not released', async () => {
    const result = { agent: MAILBOX, released: false, detached: true, co_use: true };
    const box = agentmbx({ answer: { ...RECEIPT, result }, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedHolding('refuses to release it'));
    expect(await storedOpen()).toEqual(HELD);
    expect(box.held).toBe(true);
  });

  it('never takes "unbound" as proof after an empty receipt', async () => {
    const box = agentmbx({ answer: {}, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.unbound = true;
    expect(await sessionEnd(root)).toMatchObject(refused);
    expect(await status()).toBe('active');
    // New instructions must not make it forget the mailbox either.
    expect(await sessionEnd(root, 'A second note')).toMatchObject(refused);
  });

  // Absence is observed, never proof of a release. T16738: it does show that this claim is over.
  it.each<[now: string, gone: (box: ReturnType<typeof agentmbx>) => void]>([
    [
      'held by a successor',
      (box) => Object.assign(box, { holder: { cli: 'claude', session_id: 's2' } }),
    ],
    ['available', (box) => Object.assign(box, { held: false })],
  ])('ends with a mailbox now %s after an unproven release, and never calls it released', async (_now, gone) => {
    const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.unbound = true;
    gone(box);
    const { held } = box;
    expect(await sessionEnd(root)).toMatchObject(
      endedLeaving('claim is over; it is held by '.concat(held ? 'claude session s2' : 'nobody')),
    );
    expect(box.held).toBe(held);
    expect(box.released).toEqual([`claude:${HARNESS}`]);
    expect(freshProcess()).toMatchObject({ handoff: { note: NOTE } });
  });

  it.each([
    'completed',
    'missing',
  ] as const)('saves the id before dispatch and reconciles a lost response (%s)', async (outcome) => {
    const box = agentmbx();
    box.callerIds = true;
    const runner = box.runner!;
    const ids: string[] = [];
    fault.mbx = async (args) => {
      if (args[1] === 'release') {
        const id = args[args.indexOf('--request-id') + 1]!;
        ids.push(id);
        const saved = readSessionEnd(SID, `session_end:${SID}`, root);
        expect(saved.readerPid).not.toBe(process.pid);
        expect(JSON.parse(saved.savedJson!)).toMatchObject({
          mailboxes: [{ receiptId: id, proof: { generation: PROOF.generation, seatEpoch: 0 } }],
        });
        if (ids.length === 1) {
          box.held = outcome === 'missing';
          return { missing: false, exitCode: null, stdout: '', stderr: 'connection lost' };
        }
        box.held = false;
        return {
          missing: false,
          exitCode: 0,
          stdout: JSON.stringify({ ...RECEIPT, id }),
          stderr: '',
        };
      }
      if (args[1] === 'result') {
        expect(args[2]).toBe(ids[0]);
        return outcome === 'missing'
          ? { missing: false, exitCode: 3, stdout: '', stderr: 'no identity request with that id' }
          : {
              missing: false,
              exitCode: 0,
              stdout: JSON.stringify({ ...RECEIPT, id: ids[0] }),
              stderr: '',
            };
      }
      return runner(args);
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(await sessionEnd(root)).toMatchObject(released);
    expect(ids).toEqual(outcome === 'missing' ? [ids[0], ids[0]] : [ids[0]]);
  });

  it('never submits a pending release twice, and accepts it once it completes', async () => {
    const pending = { ...RECEIPT, status: 'pending', result: undefined };
    const box = agentmbx({ answer: pending, frees: false });
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    // AgentMBX answers a pending request with exit 75.
    fault.mbx = async (args) => {
      const answer = await runner(args);
      const waiting = ['release', 'result'].includes(args[1] ?? '') && box.receipt === pending;
      return waiting ? { ...answer, exitCode: 75 } : answer;
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(await sessionEnd(root)).toMatchObject({
      ...refused,
      error: { ...refused.error, message: expect.stringContaining('is pending') },
    });
    box.receipt = RECEIPT;
    box.held = false;
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    expect(box.released).toHaveLength(1);
  });

  it.each([
    'pending',
    'lost',
    'malformed',
    'wrong mailbox',
  ])('does not reissue an uncertain RPC release on session end (%s)', async (mode) => {
    const box = agentmbx({ frees: false });
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    box.receipt =
      mode === 'wrong mailbox'
        ? { ...RECEIPT, status: 'failed', target: { ...RECEIPT.target, agent: 'another' } }
        : { ...RECEIPT, status: 'pending', result: undefined };
    const lookups: string[] = [];
    fault.mbx = async (args) => {
      if (args[1] === 'result') lookups.push(args[2]!);
      return runner(args);
    };
    let releases = 0;
    fault.rpc = {
      capabilities: async () => ({
        agentmbx: '0.5.111',
        rpc: [1],
        rpcRevision: 1,
        verbs: ['identity.release'],
      }),
      async call() {
        releases++;
        if (mode === 'lost') throw new MbxRpcTransportError('lost response', true);
        const id = mode === 'malformed' ? '--all' : RECEIPT.id;
        return {
          ok: false,
          code: 'IDENTITY_PENDING',
          outcome: 'unknown',
          message: `identity request ${id} is still pending; do not resubmit`,
          fix: `agentmbx identity result ${id} --json`,
        };
      },
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(await sessionEnd(root)).toMatchObject({
      ...refused,
      error: { ...refused.error, details: { mailbox: { state: 'unresolved' } } },
    });
    expect(await status()).toBe('active');
    const identifiable = mode === 'pending' || mode === 'wrong mailbox';
    expect(lookups).toEqual(identifiable ? [RECEIPT.id] : []);
    if (mode === 'pending') {
      box.receipt = RECEIPT;
      box.held = false;
      expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
      expect(lookups).toEqual([RECEIPT.id, RECEIPT.id]);
    }
    expect(releases).toBe(1);
    expect(box.released).toEqual([]);
  });

  it.each<[proof: string, receipt: unknown]>([
    ['empty', {}],
    ['not JSON', 'locked'],
    ['another request', { ...RECEIPT, id: '00000000-0000-4000-8000-000000000000' }],
    ['a completed receipt with no result', { ...RECEIPT, result: undefined }],
  ])('never releases again while the receipt it knows reads as %s', async (_proof, receipt) => {
    const box = agentmbx({ answer: { ...RECEIPT, status: 'pending' }, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.receipt = receipt;
    // The original harness still holds it: twice unresolved, with the same id kept.
    for (let retry = 0; retry < 2; retry++) {
      expect(await sessionEnd(root)).toMatchObject({
        ...refused,
        error: {
          ...refused.error,
          details: { mailbox: { state: 'unresolved', receiptId: RECEIPT.id } },
        },
      });
    }
    expect(box.released).toHaveLength(1);
  });

  it.each<[verdict: string, answer: { stdout: string; stderr: string; exitCode: number }]>([
    [
      'failed',
      {
        stdout: JSON.stringify({
          ...RECEIPT,
          status: 'failed',
          result: undefined,
          error: 'expired',
        }),
        stderr: '',
        exitCode: 1,
      },
    ],
    [
      'not found',
      { stdout: '', stderr: 'agentmbx: no identity request with that id', exitCode: 3 },
    ],
  ])('releases again once the known request is explicitly %s', async (_verdict, answer) => {
    agentmbx({ answer: { ...RECEIPT, status: 'pending' }, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    const box = agentmbx();
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    fault.mbx = async (args) =>
      args[1] === 'result' ? { missing: false, ...answer } : runner(args);
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    expect(box.released).toHaveLength(1);
  });

  it.each([
    { answer: '', frees: false },
    { answer: {}, frees: false },
  ])('keeps an end without a receipt id unresolved while its claim still stands (%o)', async (input) => {
    const box = agentmbx(input);
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(await sessionEnd(root)).toMatchObject({
      ...refused,
      error: {
        ...refused.error,
        fix: expect.stringContaining('only by its receipt id'),
        details: { mailbox: { state: 'unresolved', name: MAILBOX } },
      },
    });
    expect(box.released).toHaveLength(1);
  });

  it('keeps a verified receipt when the read after it fails', async () => {
    const box = agentmbx({ idle: {} });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    box.idle = { identity: { name: null, state: 'unbound' } };
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    expect(box.released).toHaveLength(1);
  });

  it('refuses a release the harness still holds afterwards, whatever the receipt says', async () => {
    agentmbx({ frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
  });

  it.each<[state: string, idle: unknown]>([
    ['unknown', { identity: { name: null, state: 'unknown' } }],
    [
      'ambiguous',
      { identity: { state: 'ambiguous', name: null, candidates: ['worker', 'other'] } },
    ],
    ['nothing', {}],
  ])('releases nothing for a harness AgentMBX reports as %s, and refuses that as proof of a release', async (_state, idle) => {
    const box = agentmbx({ idle });
    // The receipt is genuine, the read that should confirm it is not.
    const after = await sessionEnd(root, NOTE);
    expect(after).toMatchObject(refused);
    expect(after.error?.fix).toContain(BY_HAND);
    expect(after.error?.fix).not.toMatch(BYPASS);
    expect(box.released).toHaveLength(1);
    expect(await status()).toBe('active');
  });

  it('T16738: ends without a release when AgentMBX cannot say what its harness holds', async () => {
    const box = agentmbx({ idle: { identity: { name: null, state: 'ambiguous' } } });
    box.unbound = true;
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving('as ambiguous'));
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
  });

  it('never lets a retry skip a started release by disabling AgentMBX', async () => {
    const box = agentmbx({ answer: { ...RECEIPT, result: { ...RECEIPT.result, co_use: true } } });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    fault.mbx = async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' });
    expect(await sessionEnd(root)).toMatchObject({
      ...refused,
      error: { ...refused.error, message: expect.stringContaining('nothing proves it is free') },
    });
    expect(await status()).toBe('active');
    // Enabled again, the end finds the receipt itself.
    box.receipt = RECEIPT;
    fault.mbx = box.runner;
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
  });

  it('keeps the proof of a release across a later failure', async () => {
    const box = agentmbx();
    exec(
      "CREATE TRIGGER probe BEFORE UPDATE OF claimed_by_session ON tasks_tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      error: { details: { failedStep: 'commit', mailbox: { state: 'released', name: MAILBOX } } },
    });
    exec('DROP TRIGGER probe');
    fault.mbx = async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' });
    expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    expect(box.released).toHaveLength(1);
  });

  it.each([
    'lead',
    'successor',
  ])('T16738: ends, and never releases a seat that %s claimed after the end began', async (next) => {
    const office = await import('../../agents/office.js');
    fault.project = 'probe-project';
    const db = await office.openOfficeStore();
    const scope = office.parseOfficeScope('project', fault.project);
    const seat = () => office.showOffice(db, scope).office;
    const claim = (agent: string) => {
      const offered = office.designateOffice(db, {
        scope,
        designee: agent,
        designatedBy: 'owner',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      office.claimOffice(db, { scope, agent, epoch: offered.offer?.epoch ?? -1 });
    };
    claim('lead');
    const epoch = seat().epoch;
    agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(seat()).toMatchObject({ holder: 'lead', epoch });

    office.releaseOffice(db, { scope, agent: 'lead' });
    claim(next);
    agentmbx().held = false;
    const ended = await sessionEnd(root);
    expect(ended).toMatchObject({
      success: true,
      data: {
        ended: true,
        warnings: expect.arrayContaining([
          expect.stringContaining(`office seat is held by ${next} at epoch ${epoch + 1}`),
        ]),
      },
    });
    expect(ended.success && ended.data.seatReleased).toBeUndefined();
    expect(seat()).toMatchObject({ holder: next, epoch: epoch + 1 });
    expect(await status()).toBe('ended');
  });

  /** The office seat of the project, held by the agent `lead`. */
  const holdSeat = async () => {
    const office = await import('../../agents/office.js');
    fault.project = 'probe-project';
    const db = await office.openOfficeStore();
    const scope = office.parseOfficeScope('project', fault.project);
    const offered = office.designateOffice(db, {
      scope,
      designee: 'lead',
      designatedBy: 'owner',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    office.claimOffice(db, { scope, agent: 'lead', epoch: offered.offer?.epoch ?? -1 });
    return () => office.showOffice(db, scope).office;
  };

  it('releases the seat its agent holds and reports the epoch', async () => {
    const seat = await holdSeat();
    const { epoch } = seat();
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { ended: true, seatReleased: epoch },
    });
    expect(seat().holder).toBeNull();
  });

  const KEY = `env:CLAUDE_CODE_SESSION_ID=${HARNESS}`;
  const bind = (key: string, session: string, kind: string) =>
    exec(
      `INSERT INTO session_terminal_bindings (binding_key, session_id, key_kind, key_source, bound_by_provider)
       VALUES ('${key}', '${session}', '${kind}', 'CLAUDE_CODE_SESSION_ID', 1)`,
    );
  const setAgent = async (id: string, agentIdentifier: string) => {
    await (await getTaskAccessor(root)).upsertSingleSession({
      id,
      name: agentIdentifier,
      status: 'active',
      scope: { type: 'global' },
      startedAt: '2026-12-24T00:00:00.000Z',
      agentIdentifier,
      taskWork: { taskId: null, setAt: null },
    });
  };
  const released = {
    success: true,
    data: { ended: true, mailbox: { state: 'released', name: MAILBOX } },
  };

  it('refuses a different harness before ending the session or releasing its mailbox', async ({
    onTestFinished,
  }) => {
    const parent = vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    onTestFinished(() => parent.mockRestore());
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'harness-2');
    const box = agentmbx();
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: false,
      error: { code: 'E_SESSION_UNBOUND' },
    });
    expect(box.released).toEqual([]);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', HARNESS);
    expect(await sessionEnd(root, NOTE)).toMatchObject(released);
    expect(box.released).toEqual([`claude:${HARNESS}`]);
  });

  it('releases the mailbox of a lead named by CLEO_AGENT_ID', async () => {
    exec('DELETE FROM session_terminal_bindings');
    bind(`${KEY}|agent:${MAILBOX}`, SID, 'agent');
    await setAgent(SID, MAILBOX);
    vi.stubEnv('CLEO_AGENT_ID', MAILBOX);
    agentmbx();
    expect(await sessionEnd(root, NOTE)).toMatchObject(released);
  });

  // Changed by T16760: this released it, for the agent name alone. A successor has the same name.
  it('T16760: leaves a mailbox of its agent name in a harness the store never saw', async () => {
    exec('DELETE FROM session_terminal_bindings');
    await setAgent(SID, MAILBOX);
    const box = agentmbx({
      cli: 'kimi',
      session: 'kimi-9',
      answer: { ...RECEIPT, target: { ...RECEIPT.target, cli: 'kimi', session_id: 'kimi-9' } },
    });
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      endedLeaving(`${MAILBOX} is held by kimi session kimi-9`),
    );
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
  });

  describe('a successor claimed the mailbox of the same name since (T16760)', () => {
    const NEXT = 'ses_20261224000009_abcdef';
    const THERE = 'harness-9';
    const THERE_KEY = `env:CLAUDE_CODE_SESSION_ID=${THERE}`;
    /** The mailbox in the hands of `session`, where a release of that claim would succeed. */
    const held = (session: string) => {
      const target = { ...RECEIPT.target, session_id: session };
      const box = agentmbx({ session, answer: { ...RECEIPT, target } });
      const runner = box.runner;
      if (!runner) throw new Error('no runner');
      const missing = { missing: false, exitCode: 3, stdout: '' };
      fault.mbx = async (args) =>
        args[1] === 'result'
          ? { ...missing, stderr: 'no identity request with that id' }
          : runner(args);
      return box;
    };
    /** The claim of the holder, as v2026.12.31 saved it for the old session. */
    const saveClaim = async (session: string) =>
      (await getTaskAccessor(root)).setMetaValue(`session_end:${SID}`, {
        inputs: { note: NOTE },
        savedAt: '2026-12-24T01:00:00.000Z',
        mailboxes: [
          {
            name: MAILBOX,
            cli: 'claude',
            session,
            proof: { generation: PROOF.generation, seatEpoch: PROOF.seat_epoch },
            receiptId: RECEIPT.id,
          },
        ],
      });
    const expectLeft = async (box: ReturnType<typeof agentmbx>) => {
      const ended = await sessionEnd(root, NOTE);
      expect(ended.success ? null : ended.error).toBeNull();
      expect(ended.data?.mailbox?.state).toBe('unchecked');
      expect(ended.data?.warnings?.join(' ')).toContain('Left untouched');
      expect(box.released).toEqual([]);
      expect(box.held).toBe(true);
      expect(await status()).toBe('ended');
      return ended.data?.mailbox?.left?.join(' ') ?? '';
    };

    it.each(['without', 'with'])('never asks for its release, %s a saved claim', async (saved) => {
      // The new session has no provider binding, only its agent key and its process.
      await setAgent(NEXT, 'office-lead');
      bind(`${THERE_KEY}|agent:office-lead`, NEXT, 'agent');
      bind(`harness:claude:${process.pid}@now|${THERE_KEY}`, NEXT, 'harness');
      const box = held(THERE);
      if (saved === 'with') await saveClaim(THERE);
      expect(await expectLeft(box)).toContain(`claude session ${THERE}`);
    });

    it.each([
      'without',
      'with',
    ])('never releases it from inside the successor, %s a saved claim', async (saved) => {
      exec('DELETE FROM session_terminal_bindings');
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', THERE);
      // What a write with the id of the old session records is no proof of a claim either.
      bind(`harness:claude:${process.pid}@now|${THERE_KEY}|session:${SID}`, SID, 'harness');
      const box = held(THERE);
      if (saved === 'with') await saveClaim(THERE);
      expect(await expectLeft(box)).toContain(`claude session ${THERE}`);
    });

    it('never uses a saved claim that the same harness made again for its successor', async () => {
      await setAgent(NEXT, MAILBOX);
      bind(`${KEY}|agent:${MAILBOX}`, NEXT, 'agent');
      const box = held(HARNESS);
      await saveClaim(HARNESS);
      expect(await expectLeft(box)).toContain(NEXT);
    });

    // A start in the same conversation moves its key and keeps this row for the old session (T15649).
    it.each([
      'without',
      'with',
    ])('leaves it to a session of another name that took the conversation, %s a saved claim', async (saved) => {
      exec('DELETE FROM session_terminal_bindings');
      await setAgent(NEXT, 'office-lead');
      bind(KEY, NEXT, 'provider');
      bind(`${KEY}|session:${SID}`, SID, 'provider');
      const box = held(HARNESS);
      if (saved === 'with') await saveClaim(HARNESS);
      expect(await expectLeft(box)).toContain(`belongs to active session ${NEXT}`);
    });

    it('keeps its own release in doubt when a helper of the same name starts before the next end', async () => {
      const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
      expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
      await setAgent(NEXT, MAILBOX);
      bind(`${KEY}|agent:${MAILBOX}`, NEXT, 'agent');
      expect(await sessionEnd(root)).toMatchObject({
        ...refused,
        error: { ...refused.error, details: { mailbox: { receiptId: RECEIPT.id } } },
      });
      box.receipt = RECEIPT;
      box.held = false;
      expect(await sessionEnd(root)).toMatchObject(released);
      expect(box.released).toHaveLength(1);
    });

    it('names a saved claim it did not use when AgentMBX is disabled', async () => {
      await saveClaim(THERE);
      fault.mbx = async () => ({ missing: true, exitCode: null, stdout: '', stderr: '' });
      expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving(`claude session ${THERE}`));
    });

    it('leaves the mailbox of a worker to the session that runs in the holding conversation', async () => {
      exec('DELETE FROM session_terminal_bindings');
      await recordWorker(
        {
          taskId: 'T001',
          instanceId: 'inst-1',
          agentId: 'agent-t001',
          provider: 'claude-code',
          pid: null,
          pgid: null,
          worktree: root,
          leadMailbox: null,
          mailbox: MAILBOX,
          sessionId: SID,
        },
        root,
      );
      await setAgent(NEXT, 'office-lead');
      bind(`${KEY}|agent:office-lead`, NEXT, 'agent');
      expect(await expectLeft(held(HARNESS))).toContain(NEXT);
    });
  });

  // The caller has no conversation of its own, so only the binding leads to the holder.
  it.each([
    ['codex', 'CODEX_THREAD_ID'],
    ['kimi', 'KIMI_CODE_SESSION_ID'],
    ['opencode', 'OPENCODE_SESSION_ID'],
    ['agy', 'ANTIGRAVITY_CONVERSATION_ID'],
  ])('releases the mailbox held through a bound %s session', async (cli, envVar) => {
    exec('DELETE FROM session_terminal_bindings');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    bind(`env:${envVar}=conv-1`, SID, 'provider');
    const target = { ...RECEIPT.target, cli, session_id: 'conv-1' };
    const box = agentmbx({ cli, session: 'conv-1', answer: { ...RECEIPT, target } });
    expect(await sessionEnd(root, NOTE)).toMatchObject(released);
    expect(box.released).toEqual([`${cli}:conv-1`]);
  });

  // Changed by T16349: refused until then, which kept the helper of a lead from ending.
  it('leaves a mailbox named unlike the agent in a harness session it shares alone', async () => {
    exec('DELETE FROM session_terminal_bindings');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    bind('env:KIMI_CODE_SESSION_ID=conv-1|agent:lead', SID, 'agent');
    const box = agentmbx({ cli: 'kimi', session: 'conv-1', name: 'probe-lead' });
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { mailbox: { state: 'unchecked', reason: expect.stringContaining('not on record') } },
    });
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
  });

  it.each([
    ['GEMINI_SESSION_ID'],
    ['CURSOR_CONVERSATION_ID'],
    ['FUTURE_HARNESS_2_ID'],
  ])('never reports a mailbox as not held for a harness AgentMBX has no name for (%s)', async (envVar) => {
    exec('DELETE FROM session_terminal_bindings');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    bind(`env:${envVar}=conv-1`, SID, 'provider');
    const box = agentmbx({ cli: 'other', session: 'conv-1' });
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving('no AgentMBX name'));
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
  });

  it('reports unchecked, not not-held, when no harness session is recorded', async () => {
    exec('DELETE FROM session_terminal_bindings');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    agentmbx({ cli: 'kimi', session: 'conv-1', name: 'probe-lead' });
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { mailbox: { state: 'unchecked', reason: expect.stringContaining('no harness') } },
    });
  });

  describe('AgentMBX installed but unable to list identities (T15876)', () => {
    const unable = (stderr: string, exitCode: number | null = 3): MbxRunner => {
      return async (args) =>
        args[0] === 'status'
          ? {
              missing: false,
              exitCode: 0,
              stdout: '{"identity":{"name":null,"state":"unbound"}}',
              stderr: '',
            }
          : { missing: false, exitCode, stdout: '', stderr };
    };
    const NEVER_SET_UP =
      'agentmbx: mailbox is not initialized; run agentmbx setup (see: agentmbx identity --help)';

    it('ends a named agent whose HOME never had a mailbox', async () => {
      fault.mbx = unable(NEVER_SET_UP);
      expect(await sessionEnd(root, NOTE)).toMatchObject({
        success: true,
        data: { ended: true, mailbox: { state: 'unchecked', reason: expect.any(String) } },
      });
      expect(await status()).toBe('ended');
    });

    it.each<[why: string, stderr: string, exitCode: number | null]>([
      ['a call killed at its time limit', '', null],
      ['another failure with the same exit code', 'agentmbx: mailbox is locked', 3],
      ['the same words with another exit code', NEVER_SET_UP, 1],
    ])('keeps the session open after %s, and a rerun ends it', async (_why, stderr, exitCode) => {
      fault.mbx = unable(stderr, exitCode);
      expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
      expect(await status()).toBe('active');
      fault.mbx = unable(NEVER_SET_UP);
      expect(await sessionEnd(root)).toMatchObject({ success: true, data: { ended: true } });
    });

    it('refuses when a lead record says this session held a mailbox', async () => {
      writeLeadRecord(root, {
        epicId: 'T900',
        processes: [],
        mode: 'interactive',
        cleoSessionId: SID,
        providerSessionId: HARNESS,
        providerCli: 'claude',
        mailbox: MAILBOX,
        mailboxProof: { generation: PROOF.generation, seatEpoch: PROOF.seat_epoch },
        tempDir: null,
        startedAt: '2026-12-24T00:00:00.000Z',
      });
      fault.mbx = unable(NEVER_SET_UP);
      expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
      expect(await status()).toBe('active');
    });

    it('refuses while an earlier release is unproven', async () => {
      agentmbx({ answer: PENDING_RELEASE, frees: false });
      expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
      fault.mbx = unable(NEVER_SET_UP);
      expect(await sessionEnd(root)).toMatchObject(refused);
      expect(await status()).toBe('active');
    });
  });

  // What AgentMBX 0.5.123 answers when it may not signal the holder, as from a sandbox (T16186).
  const UNVERIFIED = {
    state: 'unknown',
    claimable: false,
    reason: `held by claude session ${HARNESS}, whose process could not be verified right now; retry shortly`,
  };
  const unverified = (row: Record<string, unknown> = {}) => {
    const box = agentmbx();
    box.proof = null;
    box.row = { ...UNVERIFIED, ...row };
    return box;
  };
  const openMailboxes = async () =>
    (await getTaskAccessor(root)).getMetaValue('session_end_open_mailboxes');
  const OPEN = { sessionId: SID, name: MAILBOX, cli: 'claude', session: HARNESS };

  it.each<[row: string, row: Record<string, unknown>, why: string]>([
    ['unverifiable', {}, 'cannot verify it from here'],
    ['quiet in a shared process', { state: 'idle', claimable: true }, 'no mailbox activity'],
  ])('T16186: ends, and leaves its own mailbox held, when AgentMBX calls it %s', async (_, row, why) => {
    const box = unverified(row);
    const ended = await sessionEnd(root, NOTE);
    expect(ended).toMatchObject({
      success: true,
      data: { ended: true, mailbox: { state: 'open', name: MAILBOX } },
    });
    const warnings = ended.success ? (ended.data.warnings ?? []) : [];
    expect(warnings.filter((text) => text.includes(`mailbox ${MAILBOX}`))).toEqual([
      expect.stringMatching(new RegExp(`${why}.*mbx_identity \\{"action":"release"\\}`)),
    ]);
    expect(await status()).toBe('ended');
    expect(box.released).toEqual([]);
    expect(await openMailboxes()).toEqual([OPEN]);
  });

  it.each<[why: string, change: (box: ReturnType<typeof agentmbx>) => void]>([
    ['another conversation holds it', (box) => (box.holder = { cli: 'claude', session_id: 'x' })],
    ['another harness holds it', (box) => (box.holder = { cli: 'codex', session_id: HARNESS })],
    ['the name is in conflict', (box) => (box.row['state'] = 'conflict')],
    ['the row contradicts itself', (box) => (box.row['claimable'] = true)],
    ['a lease proof comes with it', (box) => (box.proof = PROOF)],
    ['the holder has no session', (box) => (box.row['holder'] = { cli: 'claude' })],
    // The bound harness still names the mailbox; the caller is no conversation at all.
    ['nobody calls from it', () => vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined)],
  ])('T16186, T16738: ends without calling the mailbox its own when %s', async (_, change) => {
    const box = unverified();
    change(box);
    expect(await sessionEnd(root, NOTE)).toMatchObject(endedLeaving(MAILBOX));
    expect(await status()).toBe('ended');
    expect(box.held).toBe(true);
    expect(box.released).toEqual([]);
    expect(await openMailboxes()).toBeNull();
  });

  it('T16186: still refuses when a release was started before the row became unverifiable', async () => {
    const box = agentmbx({ answer: PENDING_RELEASE, frees: false });
    expect(await sessionEnd(root, NOTE)).toMatchObject(refused);
    expect(box.released).toHaveLength(1);
    box.proof = null;
    box.row = { ...UNVERIFIED };
    expect(await sessionEnd(root)).toMatchObject(refused);
    expect(await status()).toBe('active');
    expect(box.released).toHaveLength(1);
    expect(await openMailboxes()).toBeNull();
  });

  it.each<[now: string, change: (box: ReturnType<typeof agentmbx>) => void, open: object[]]>([
    ['is still held as recorded', () => {}, [OPEN]],
    ['cannot be read', (box) => (box.row['state'] = 'conflict'), [OPEN]],
    ['is free', (box) => Object.assign(box, { held: false, row: {} }), []],
    [
      'has a new holder',
      (box) =>
        Object.assign(box, {
          row: {},
          proof: PROOF,
          holder: { cli: 'codex', session_id: 'successor' },
        }),
      [],
    ],
  ])('T16186: a later end checks a mailbox left open that %s, and never releases it', async (_, change, open) => {
    const box = unverified();
    expect(await sessionEnd(root, NOTE)).toMatchObject({ success: true });
    change(box);
    const next = 'ses_20261224000002_abcdef';
    await setAgent(next, 'successor');
    bind('env:CODEX_THREAD_ID=codex-1', next, 'provider');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv('CODEX_THREAD_ID', 'codex-1');
    vi.stubEnv('CLEO_SESSION_ID', next);
    expect(await sessionEnd(root, NOTE)).toMatchObject({ success: true, data: { ended: true } });
    expect(await openMailboxes()).toEqual(open);
    expect(box.released).toEqual([]);
  });

  it("releases the mailbox of the session's lead record", async () => {
    exec('DELETE FROM session_terminal_bindings');
    writeLeadRecord(root, {
      epicId: 'T900',
      processes: [],
      mode: 'interactive',
      cleoSessionId: SID,
      providerSessionId: HARNESS,
      providerCli: 'claude',
      mailbox: 'epic-lead',
      mailboxProof: { generation: PROOF.generation, seatEpoch: PROOF.seat_epoch },
      tempDir: null,
      startedAt: '2026-12-24T00:00:00.000Z',
    });
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    const answer = {
      ...RECEIPT,
      target: { ...RECEIPT.target, agent: 'epic-lead' },
      result: { ...RECEIPT.result, agent: 'epic-lead' },
    };
    const box = agentmbx({ name: 'epic-lead', answer });
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { ended: true, mailbox: { state: 'released', name: 'epic-lead' } },
    });
    expect(box.released).toEqual([`claude:${HARNESS}`]);
  });

  // T16349: a helper's end released the seat of the live lead whose conversation it ran in.
  it.each([
    ['without an agent name', null, 'provider'],
    ['with its own name, as the last to start there', 'helper', 'provider'],
    ['with its own name beside the lead', 'helper', 'agent'],
  ])('T16349: ends a helper %s, and leaves the mailbox of the lead in its conversation alone', async (_, agent, kind) => {
    const lead = 'ses_20261224000001_abcdef';
    exec('DELETE FROM session_terminal_bindings');
    await setAgent(lead, 'office-lead');
    bind(`${KEY}|agent:office-lead`, lead, 'agent');
    bind(kind === 'agent' ? `${KEY}|agent:helper` : KEY, SID, kind);
    exec(
      `UPDATE tasks_sessions SET agent_identifier = ${agent ? `'${agent}'` : 'NULL'} WHERE id = '${SID}'`,
    );
    const box = agentmbx({ name: 'office-lead' });
    const runner = box.runner;
    if (!runner) throw new Error('no runner');
    const calls: string[] = [];
    fault.mbx = async (args) => {
      calls.push(args.slice(0, 2).join(' '));
      return runner(args);
    };
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { ended: true, mailbox: { state: 'unchecked' } },
    });
    expect(await status()).toBe('ended');
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
    // Without a name or a lead record nothing is even read.
    if (!agent) expect(calls).toEqual([]);
  });

  it.each<[who: string, lead: { name: string; status: string; seat?: true }, child: string | null]>(
    [
      ['a child of the live lead', { name: 'lead', status: 'active' }, 'parent_session_id'],
      ['a helper the lead spawned', { name: 'lead', status: 'ended' }, 'spawned_by_session_id'],
      ['a child of an ended lead', { name: 'lead', status: 'ended' }, 'parent_session_id'],
      ['a session beside the live lead', { name: 'lead', status: 'active' }, null],
      ['one beside a lead by its checkpoint', { name: 'x', status: 'active', seat: true }, null],
    ],
  )('T16349: ends %s that inherited its agent name, and leaves mailbox and office seat held', async (_, {
    name,
    status: leadStatus,
    seat,
  }, child) => {
    const lead = 'ses_20261224000001_abcdef';
    await setAgent(lead, name);
    exec(`UPDATE tasks_sessions SET status = '${leadStatus}' WHERE id = '${lead}'`);
    if (child) exec(`UPDATE tasks_sessions SET ${child} = '${lead}' WHERE id = '${SID}'`);
    if (seat) {
      const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
      const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
      await (await getTaskAccessor(root)).setMetaValue('lead_checkpoint', {
        ...{ version: 1, phase: 'active', at: new Date().toISOString(), externalAt: null },
        ...{ sessionId: lead, agent: MAILBOX, officeEpoch: null, taskId: null, intent: null },
        ...{ ...none, omitted, warnings: [] },
      });
    }
    const box = agentmbx();
    const office = await holdSeat();
    const { epoch } = office();
    const ended = await sessionEnd(root, NOTE);
    expect(ended).toMatchObject({
      success: true,
      data: { mailbox: { state: 'unchecked', reason: expect.stringContaining('stays held') } },
    });
    expect(ended.success && ended.data.seatReleased).toBeUndefined();
    expect(office()).toMatchObject({ holder: 'lead', epoch });
    expect(await status()).toBe('ended');
    expect(box.released).toEqual([]);
    expect(box.held).toBe(true);
  });

  it('T16437: skips worker loading when only stopped and foreign workers exist', async () => {
    exec(`INSERT INTO tasks_agent_instances (id, agent_type, session_id, stopped_at) VALUES
      ('old', 'executor', '${SID}', '2026-12-24T01:00:00Z'),
      ('other', 'executor', 'ses_20261224000001_abcdef', NULL)`);
    const load = vi.fn(() => vi.importActual('../../orchestrate/worker-records.js'));
    vi.doMock('../../orchestrate/worker-records.js', load);
    try {
      const box = agentmbx();
      expect(await sessionEnd(root, NOTE)).toMatchObject(released);
      expect(box.released).toEqual([`claude:${HARNESS}`]);
      expect(load).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../../orchestrate/worker-records.js');
    }
  });

  // T16364: the store records which mailbox the spawn named for the worker of this session.
  it.each([
    ['releases the mailbox on its worker record', null],
    ['leaves it when another live session goes by that name', 'proj-t001'],
    ['leaves it when the record belongs to another session', 'other-record'],
  ])('T16364: the end of a worker %s', async (_, other) => {
    const name = 'proj-t001';
    const sibling = 'ses_20261224000001_abcdef';
    await setAgent(sibling, other ?? 'someone-else');
    await recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-1',
        agentId: 'lead',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: root,
        leadMailbox: null,
        mailbox: name,
        sessionId: other === 'other-record' ? sibling : SID,
      },
      root,
    );
    const answer = {
      ...RECEIPT,
      target: { ...RECEIPT.target, agent: name },
      result: { ...RECEIPT.result, agent: name },
    };
    const box = agentmbx({ name, answer });
    expect(await sessionEnd(root, NOTE)).toMatchObject(
      other
        ? { success: true, data: { mailbox: { state: 'unchecked' } } }
        : { success: true, data: { ended: true, mailbox: { state: 'released', name } } },
    );
    expect(box.released).toEqual(other ? [] : [`claude:${HARNESS}`]);
  });

  it.each([
    'ended',
    'crashed, and is still marked active',
    'may still run, and the lead has a lead record',
  ])('T16349: a lead still releases its own beside another session of its name that %s', async (how) => {
    const other = 'ses_20261224000001_abcdef';
    await setAgent(other, MAILBOX);
    if (how === 'ended') exec(`UPDATE tasks_sessions SET status = 'ended' WHERE id = '${other}'`);
    else if (how.startsWith('crashed'))
      bind(
        'harness:claude:99999999@Thu Jan 1 00:00:00 1970|env:CLAUDE_CODE_SESSION_ID=harness-0',
        other,
        'harness',
      );
    else
      writeLeadRecord(root, {
        epicId: 'T900',
        processes: [],
        mode: 'interactive',
        cleoSessionId: SID,
        providerSessionId: HARNESS,
        providerCli: 'claude',
        mailbox: MAILBOX,
        mailboxProof: { generation: PROOF.generation, seatEpoch: PROOF.seat_epoch },
        tempDir: null,
        startedAt: '2026-12-24T00:00:00.000Z',
      });
    const box = agentmbx();
    const office = await holdSeat();
    const { epoch } = office();
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      ...released,
      data: { ...released.data, seatReleased: epoch },
    });
    expect(box.released).toEqual([`claude:${HARNESS}`]);
    expect(office().holder).toBeNull();
  });

  it('releases the mailbox its spawn named for a worker in that same harness (T16364)', async () => {
    exec('DELETE FROM session_terminal_bindings');
    const { recordWorker } = await import('../../orchestrate/worker-records.js');
    await recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-1',
        agentId: 'agent-t001',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: root,
        leadMailbox: null,
        mailbox: MAILBOX,
        sessionId: SID,
      },
      root,
    );
    const box = agentmbx();
    expect(await sessionEnd(root, NOTE)).toMatchObject(released);
    expect(box.released).toEqual([`claude:${HARNESS}`]);
  });

  it('leaves a mailbox alone when its harness session belongs to another active session', async () => {
    exec('DELETE FROM session_terminal_bindings');
    await setAgent('ses_20261224000001_abcdef', 'teammate');
    bind(KEY, 'ses_20261224000001_abcdef', 'provider');
    bind(`${KEY}|agent:lead`, SID, 'agent');
    const box = agentmbx();
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { mailbox: { state: 'unchecked', reason: expect.stringContaining('belongs to') } },
    });
    expect(box.released).toEqual([]);
  });
});
