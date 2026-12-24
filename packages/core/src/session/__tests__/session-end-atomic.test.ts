/**
 * One `session end` saves, releases, commits and reads back, or reports the
 * step that failed and leaves the session active (T15648).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailboxReleasePort } from '../../sessions/session-end-release.js';

const fault = vi.hoisted(() => ({
  decisions: null as Error | null,
  /** Which read-back (1 = saved copy, 2 = commit) returns other bytes. */
  readBack: 0,
  reads: 0,
  seat: false,
  mbx: null as MailboxReleasePort | null,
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
      return null;
    },
  };
});
vi.mock('../../orchestrate/agentmbx.js', async (original) => {
  const real = await original<typeof import('../../orchestrate/agentmbx.js')>();
  return { ...real, createAgentMbxClient: () => fault.mbx ?? real.createAgentMbxClient() };
});

import { allocateScratch, releaseScratch } from '../../paths.js';
import { registerBackgroundJob } from '../../sessions/background-jobs.js';
import { getHandoff } from '../../sessions/handoff.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { ExodusRunInProgressError } from '../../store/exodus/abort-events.js';
import { closeAllDatabases, getNativeTasksDb } from '../../store/sqlite.js';
import { sessionEnd, sessionResume } from '../engine-ops.js';

const SID = 'ses_20261224000000_abcdef';
const HARNESS = 'harness-1';
const NOTE = 'HOLD for inventory Δ';
let root: string;

/** A mailbox held by {@link HARNESS}; `release` answers as told and frees it only when `frees`. */
function mailbox(answer: 'ok' | 'refused', frees: boolean): MailboxReleasePort {
  let name: string | null = 'probe-lead';
  const status = () => ({ name, state: name ? 'bound' : 'unbound', unread: 0 });
  return {
    status: async (s) => {
      expect(s).toEqual({ cli: 'claude', session: HARNESS });
      return { ok: true, value: status() };
    },
    release: async (s, expectedName) => {
      expect([s, expectedName]).toEqual([{ cli: 'claude', session: HARNESS }, 'probe-lead']);
      if (frees) name = null;
      return answer === 'ok'
        ? { ok: true, value: status() }
        : { ok: false, warning: 'released:false co_use:true' };
    },
  };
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
  Object.assign(fault, { decisions: null, readBack: 0, reads: 0, seat: false, mbx: null });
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
  it('commits handoff, debrief, status and claims together and reports what it released', async () => {
    fault.mbx = mailbox('ok', true);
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
        mailbox: { state: 'released', name: 'probe-lead' },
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
      () => (fault.mbx = mailbox('refused', false)),
      () => (fault.mbx = mailbox('ok', true)),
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
    const saved = !['prepare', 'save'].includes(step);
    expect(await sessionEnd(root, saved ? undefined : NOTE)).toMatchObject({
      success: true,
      data: { ended: true, claimsReleased: ['T001'] },
    });
    expect(freshProcess()).toMatchObject({ status: 'ended', handoff: { note: NOTE }, claims: 0 });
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

  it('refuses a release the harness still holds afterwards, whatever the receipt says', async () => {
    fault.mbx = mailbox('ok', false);
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: false,
      error: { details: { failedStep: 'mail.release', ended: false } },
    });
  });

  it('never releases a mailbox whose harness session belongs to another CLEO session', async () => {
    exec('DELETE FROM session_terminal_bindings');
    fault.mbx = mailbox('ok', true);
    const release = vi.spyOn(fault.mbx, 'release');
    expect(await sessionEnd(root, NOTE)).toMatchObject({
      success: true,
      data: { mailbox: { state: 'unchecked' } },
    });
    expect(release).not.toHaveBeenCalled();
  });
});
