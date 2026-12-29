/**
 * An end killed between its save and its commit leaves its note in the store.
 * Closing the orphan brings it to the next briefing, once and never over a newer one.
 *
 * @task T16277
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { SessionEndSaved } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSourceLoader } from '../../__tests__/source-loader.js';
import { sessionEnd } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  insertHandoffEntry,
  savedSessionEndKey,
  unbindSessionTerminals,
  updateSession,
} from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { computeBriefing } from '../briefing.js';
import { type HandoffData, holdExcerpts } from '../handoff.js';
import { closeOrphanedSessions } from '../orphan-recovery.js';
import { computeResumeBoard } from '../resume-board.js';
import { TERMINAL_KEY_SOURCES, type TerminalKey } from '../terminal-identity.js';

const KILLED = 'ses_20261216100000_killed';
const NEWER = 'ses_20261216110000_newer1';
const MINUTE = 60_000;

let env: TestDbEnv;

beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
  vi.stubEnv('CLEO_SESSION_ID', '');
  vi.stubEnv('CLEO_AGENT_ID', '');
  for (const source of TERMINAL_KEY_SOURCES) {
    if (source.kind === 'provider') vi.stubEnv(source.envVar, undefined);
  }
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'First', status: 'pending', priority: 'high' },
  ]);
  await start(KILLED);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await env.cleanup();
});

async function start(id: string): Promise<void> {
  const at = new Date(Date.now() - 30 * MINUTE).toISOString();
  await env.accessor.upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  });
}

/** What an end killed after its save leaves behind. */
async function savedOnly(saved: SessionEndSaved): Promise<void> {
  await env.accessor.setMetaValue(savedSessionEndKey(KILLED), saved);
}

const DEAD_HARNESS: TerminalKey = {
  key: 'harness:claude:900001@Thu Jan 1 00:00:00 1970',
  source: 'process',
  kind: 'harness',
};

/** Every row a recovery would change. */
function stored() {
  const db = getNativeTasksDb(env.tempDir)!;
  return [
    'SELECT * FROM tasks_sessions ORDER BY id',
    'SELECT * FROM tasks_session_handoff_entries ORDER BY id',
    "SELECT * FROM tasks_schema_meta WHERE key LIKE 'session_end:%' ORDER BY key",
    'SELECT * FROM session_terminal_bindings ORDER BY binding_key',
  ].map((sql) => db.prepare(sql).all());
}

/** Close {@link KILLED}, whose harness process is gone. */
async function closeOrphan() {
  await bindTerminalToSession(KILLED, env.tempDir, [DEAD_HARNESS]);
  return closeOrphanedSessions(env.tempDir, {
    now: Date.now() + 10 * MINUTE,
    isHarnessLive: () => false,
    keys: [],
  });
}

async function handoffOf(id: string): Promise<Partial<HandoffData>> {
  return JSON.parse((await getSession(id, env.tempDir))?.handoffJson ?? '{}');
}

describe('an end killed before it committed (T16277)', () => {
  it.skipIf(process.platform === 'win32')(
    'a real kill between save and commit still brings the note to the next briefing, once',
    async () => {
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
      // The debrief asks git for the branch after the save, so this git kills the end there.
      const bin = join(env.tempDir, 'bin');
      mkdirSync(bin);
      writeFileSync(
        join(bin, 'git'),
        '#!/bin/sh\n[ "$*" = "rev-parse --abbrev-ref HEAD" ] && kill -9 "$PPID"\nexit 1\n',
      );
      chmodSync(join(bin, 'git'), 0o755);
      const engine = new URL('../../session/engine-ops.ts', import.meta.url).href;
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          writeSourceLoader(env.tempDir),
          '--input-type=module',
          '-e',
          `const {sessionEnd}=await import(${JSON.stringify(engine)});console.log(JSON.stringify(await sessionEnd(${JSON.stringify(env.tempDir)},'KILLED NOTE')));`,
        ],
        {
          env: {
            ...process.env,
            CLEO_SESSION_ID: KILLED,
            PATH: `${bin}${delimiter}${process.env['PATH']}`,
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(child.signal, child.stdout + child.stderr).toBe('SIGKILL');
      const key = savedSessionEndKey(KILLED);
      expect((await env.accessor.getMetaValue<SessionEndSaved>(key))?.inputs.note).toBe(
        'KILLED NOTE',
      );
      expect((await getSession(KILLED, env.tempDir))?.status).toBe('active');

      // T16480: five minutes later the briefing and a bare resume show it, by reading only.
      await unbindSessionTerminals(KILLED, env.tempDir);
      await bindTerminalToSession(KILLED, env.tempDir, [DEAD_HARNESS]);
      const killed = await getSession(KILLED, env.tempDir);
      const lastActivity = new Date(Date.now() - 10 * MINUTE).toISOString();
      await env.accessor.upsertSingleSession({ ...killed!, lastActivity });
      // Long idle, but the note was saved just now: that end could still be running.
      expect((await computeBriefing(env.tempDir)).resume).not.toHaveProperty('crashedSessions');
      const saved = await env.accessor.getMetaValue<SessionEndSaved>(key);
      await savedOnly({ ...saved!, savedAt: lastActivity });
      const before = stored();
      const shown = {
        count: 1,
        sessions: [
          {
            sessionId: KILLED,
            note: expect.stringMatching(
              new RegExp(`^\\[recovered from ${KILLED}, end interrupted \\S+Z\\] KILLED NOTE$`),
            ),
            tasks: [],
            adopt: `cleo claim adopt ${KILLED}`,
          },
        ],
      };
      expect((await computeBriefing(env.tempDir)).resume?.crashedSessions).toMatchObject(shown);
      const board = () => computeResumeBoard(env.tempDir, { prs: false, mbx: false });
      expect((await board()).summary.crashedSessions).toMatchObject(shown);
      expect(stored()).toEqual(before);

      const { closed, failed } = await closeOrphan();

      expect(failed).toEqual([]);
      expect(closed.map((o) => o.sessionId)).toEqual([KILLED]);
      const briefing = await computeBriefing(env.tempDir);
      expect(briefing.lastSession?.handoff.note).toMatch(
        new RegExp(`^\\[recovered from ${KILLED}, end interrupted \\S+Z\\] KILLED NOTE$`),
      );
      // The handoff carries it now, so it is not shown a second time.
      expect(briefing.resume).not.toHaveProperty('crashedSessions');
      expect((await board()).summary).not.toHaveProperty('crashedSessions');
      expect(await env.accessor.getMetaValue(key)).toBeNull();
      expect((await closeOrphan()).closed).toEqual([]);
    },
    90_000,
  );

  it('never stands before the note of a session that ended later', async () => {
    await savedOnly({
      inputs: { note: 'OLD NOTE' },
      savedAt: new Date(Date.now() - 20 * MINUTE).toISOString(),
    });
    await start(NEWER);
    vi.stubEnv('CLEO_SESSION_ID', NEWER);
    expect((await sessionEnd(env.tempDir, 'NEW NOTE')).success).toBe(true);
    vi.stubEnv('CLEO_SESSION_ID', '');

    await closeOrphan();

    const briefing = await computeBriefing(env.tempDir);
    expect(briefing.lastSession?.handoff.note).toBe('NEW NOTE');
    expect(briefing.projectHandoff?.workstreams.map((w) => w.note)).toContainEqual(
      expect.stringMatching(/^\[recovered from .+ OLD NOTE$/),
    );
  });

  it('keeps the derived steps beside a note saved by an older CLEO', async () => {
    await env.accessor.claimTask('T001', { sessionId: KILLED, agentId: null, mode: 'acquire' });
    await savedOnly({ inputs: { note: 'JUST A NOTE' } });
    await closeOrphan();
    const handoff = await handoffOf(KILLED);
    expect(handoff.note).toMatch(/\] JUST A NOTE$/);
    expect(handoff.generatedContinuation).toBe(true);
  });

  it('puts the steps the agent gave in place of the derived ones', async () => {
    await env.accessor.claimTask('T001', { sessionId: KILLED, agentId: null, mode: 'acquire' });
    await savedOnly({
      inputs: { nextAction: 'Ship it' },
      savedAt: new Date().toISOString(),
    });
    const { closed } = await closeOrphan();
    const handoff = await handoffOf(KILLED);
    expect(handoff.nextAction).toBe('Ship it');
    expect(handoff.note).toContain(`[recovered from ${KILLED}, `);
    expect(handoff.generatedContinuation).toBeUndefined();
    expect(closed[0]?.continuation).toEqual(handoff.continuation);
  });

  it('keeps the derived steps when the session worked on after a refused end', async () => {
    await env.accessor.claimTask('T001', { sessionId: KILLED, agentId: null, mode: 'acquire' });
    await savedOnly({
      inputs: { note: 'STILL TOLD', nextAction: 'Old step' },
      savedAt: new Date(Date.now() - 40 * MINUTE).toISOString(),
    });
    await closeOrphan();
    const handoff = await handoffOf(KILLED);
    expect(handoff.note).toMatch(/\] STILL TOLD$/);
    expect(handoff.nextAction).toContain('continue T001');
    expect(handoff.generatedContinuation).toBe(true);
  });

  it('keeps the first mark when a resumed session is killed again in an end without a note', async () => {
    await savedOnly({ inputs: { note: 'Built it. STOP merging #334.\nHOLD releases.' } });
    await closeOrphan();
    const { note } = await handoffOf(KILLED);
    await updateSession(KILLED, { status: 'active', endedAt: null }, env.tempDir);
    // An end given no note saves the one the session already has.
    await savedOnly({
      inputs: { note: note ?? undefined },
      savedAt: new Date(Date.now() + MINUTE).toISOString(),
    });
    expect((await closeOrphan()).closed.map((o) => o.sessionId)).toEqual([KILLED]);

    const again = (await handoffOf(KILLED)).note ?? '';
    expect(again).toBe(note);
    expect(holdExcerpts(again)).toEqual([
      expect.stringMatching(/^\[recovered from \S+, end interrupted \S+\] STOP merging #334\.$/),
      expect.stringMatching(/^\[recovered from \S+, end interrupted \S+\] HOLD releases\.$/),
    ]);
  });

  it('replaces the handoff a resumed session logged before, not one logged after', async () => {
    await insertHandoffEntry(KILLED, JSON.stringify({ note: 'LOGGED' }), env.tempDir);
    await savedOnly({
      inputs: { note: 'EARLIER' },
      savedAt: new Date(Date.now() - 20 * MINUTE).toISOString(),
    });
    await closeOrphan();
    expect((await handoffOf(KILLED)).note).toBe('LOGGED');

    await savedOnly({
      inputs: { note: 'LATER' },
      savedAt: new Date(Date.now() + MINUTE).toISOString(),
    });
    expect((await closeOrphan()).failed).toEqual([]);
    expect((await handoffOf(KILLED)).note).toMatch(/\] LATER$/);
  });
});
