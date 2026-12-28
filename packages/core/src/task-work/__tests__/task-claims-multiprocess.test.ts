/**
 * Leased claims across REAL processes (T12502 AC1).
 *
 * Two separate `node` processes, each bound to its own session through
 * `CLEO_SESSION_ID` and each with its own SQLite connection, run `startTask`
 * on the same task at the same instant (released together from a start
 * barrier). The claim is a compare-and-set inside the start's write
 * transaction, so exactly one start wins; the other is refused with
 * `E_TASK_CLAIMED` (exit code 35) naming the winner's session, and the stored
 * lease is the winner's. A read-then-write claim would let both succeed.
 *
 * The children import the COMPILED modules from `packages/core/dist/` (build
 * first); without a build the suite is skipped with a reason.
 *
 * @task T12502
 * @epic T12497
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ExitCode, type Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runRacingChildren } from '../../store/__tests__/race-store-children.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession } from '../../store/session-store.js';
import { resetDbState } from '../../store/sqlite.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_PKG_ROOT = resolve(__dirname, '..', '..', '..');
const TASK_WORK_DIST = resolve(CORE_PKG_ROOT, 'dist', 'task-work', 'index.js');
const ACCESSOR_DIST = resolve(CORE_PKG_ROOT, 'dist', 'store', 'data-accessor.js');

const ENGINE_DIST = resolve(CORE_PKG_ROOT, 'dist', 'tasks', 'engine-wrap-ops.js');

const DIST_MISSING = ![TASK_WORK_DIST, ACCESSOR_DIST, ENGINE_DIST].every((p) => existsSync(p));
if (DIST_MISSING) {
  process.stderr.write(
    'task-claims-multiprocess: SKIPPED — packages/core/dist is not built ' +
      '(run `pnpm --filter @cleocode/core run build`).\n',
  );
}

/** The last JSON line a child printed. */
function lastJson(stdout: string): {
  ok: boolean;
  session?: string;
  code?: number;
  details?: { holder?: { sessionId?: string } };
  error?: { code?: string };
} {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '{}');
}

function session(id: string): Session {
  return {
    id,
    name: `session-${id}`,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: new Date().toISOString(),
  };
}

describe.skipIf(DIST_MISSING)('startTask claim CAS — real processes (T12502)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Target', status: 'pending', priority: 'medium' },
    ]);
  });

  afterEach(async () => {
    resetDbState();
    await env.cleanup();
  });

  it('two sessions start the same task at once: exactly one wins, the other gets E_TASK_CLAIMED', async () => {
    const ROUNDS = 5;
    for (let round = 0; round < ROUNDS; round++) {
      const sessions = ['a', 'b'].map((p) => `ses_2026092900000${round}_${p.repeat(6)}`);
      for (const id of sessions) await env.accessor.upsertSingleSession(session(id));

      const children = sessions.map((sessionId) => ({
        env: {
          ...process.env,
          CLEO_DIR: env.cleoDir,
          CLEO_HOME: join(env.tempDir, '.cleo-home'),
          CLEO_SESSION_ID: sessionId,
          CLEO_AGENT_ID: '',
        },
        script: `
          (async () => {
            const { startTask } = await import(${JSON.stringify(pathToFileURL(TASK_WORK_DIST).href)});
            const { getTaskAccessor } = await import(${JSON.stringify(pathToFileURL(ACCESSOR_DIST).href)});
            const projectRoot = ${JSON.stringify(env.tempDir)};
            await (await getTaskAccessor(projectRoot)).loadSingleTask('T001');
            await waitForGo();
            try {
              await startTask('T001', projectRoot);
              process.stdout.write(JSON.stringify({ ok: true, session: process.env.CLEO_SESSION_ID }) + '\\n');
            } catch (e) {
              process.stdout.write(JSON.stringify({ ok: false, code: e.code, details: e.details }) + '\\n');
            }
          })().then(
            () => process.exit(0),
            (e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(2); },
          );
        `,
      }));

      const outcomes = await runRacingChildren(children, join(env.tempDir, `round-${round}`));
      const results = outcomes.map(lastJson);
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]?.code).toBe(ExitCode.TASK_CLAIMED);
      expect(losers[0]?.details?.holder?.sessionId).toBe(winners[0]?.session);

      resetDbState();
      const { createSqliteDataAccessor } = await import('../../store/sqlite-data-accessor.js');
      const fresh = await createSqliteDataAccessor(env.tempDir);
      try {
        const stored = await fresh.loadSingleTask('T001');
        expect(stored?.claim?.sessionId).toBe(winners[0]?.session);
        // Free the task for the next round.
        await fresh.unclaimTask('T001', { sessionId: null, force: true });
      } finally {
        await fresh.close();
      }
      resetDbState();
      const { getTaskAccessor } = await import('../../store/data-accessor.js');
      env.accessor = await getTaskAccessor(env.tempDir);
    }
  }, 240_000);

  it.each([
    ['a second lead takes over too', 'b', 'takeOver'],
    ['the holder comes back and renews', 'a', 'renew'],
  ] as const)(
    'T15922: a take-over from a dead holder has one winner when %s',
    async (_name, rival, flag) => {
      for (let round = 0; round < 5; round++) {
        const id = (p: string) => `ses_2026092900000${round}_${p.repeat(6)}`;
        const at = new Date(Date.now() - 10 * 60_000).toISOString();
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        await env.accessor.upsertSingleSession({ ...session(id('a')), startedAt: at });
        for (const p of ['b', 'c']) await env.accessor.upsertSingleSession(session(id(p)));
        await bindTerminalToSession(id('a'), env.tempDir, [
          {
            key: `harness:claude:${dead}@Thu Jan 1 00:00:00 1970`,
            source: 'process',
            kind: 'harness',
          },
        ]);
        await env.accessor.claimTask('T001', {
          sessionId: id('a'),
          agentId: null,
          mode: 'acquire',
          now: at,
        });
        const children = [
          { sessionId: id('c'), params: { taskId: 'T001', takeOver: true } },
          { sessionId: id(rival), params: { taskId: 'T001', [flag]: true } },
        ].map(({ sessionId, params }) => ({
          env: {
            ...process.env,
            HOME: env.tempDir,
            CLEO_DIR: env.cleoDir,
            CLEO_HOME: join(env.tempDir, '.cleo-home'),
            CLEO_SESSION_ID: sessionId,
            CLEO_AGENT_ID: '',
          },
          script: `
          (async () => {
            const { taskClaim } = await import(${JSON.stringify(pathToFileURL(ENGINE_DIST).href)});
            const { getTaskAccessor } = await import(${JSON.stringify(pathToFileURL(ACCESSOR_DIST).href)});
            const projectRoot = ${JSON.stringify(env.tempDir)};
            await (await getTaskAccessor(projectRoot)).loadSingleTask('T001');
            await waitForGo();
            const r = await taskClaim(projectRoot, ${JSON.stringify(params)});
            process.stdout.write(JSON.stringify({ ok: r.success, session: process.env.CLEO_SESSION_ID, error: r.error }) + '\\n');
          })().then(
            () => process.exit(0),
            (e) => { process.stderr.write(String((e && e.stack) || e)); process.exit(2); },
          );
        `,
        }));
        const results = (
          await runRacingChildren(children, join(env.tempDir, `takeover-${flag}-${round}`))
        ).map(lastJson);
        const winners = results.filter((r) => r.ok);
        expect(winners, JSON.stringify(results)).toHaveLength(1);
        expect(results.find((r) => !r.ok)?.error?.code).toBe('E_TASK_CLAIMED');

        resetDbState();
        const { getTaskAccessor } = await import('../../store/data-accessor.js');
        env.accessor = await getTaskAccessor(env.tempDir);
        expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(
          winners[0]?.session,
        );
        await env.accessor.unclaimTask('T001', { sessionId: null, force: true });
      }
    },
    240_000,
  );
});
