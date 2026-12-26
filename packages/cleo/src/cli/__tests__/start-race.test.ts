/**
 * T15876: a helper that inherited the lead's agent name starts a session while the
 * lead starts a task or adopts a crashed session. Real CLI processes on one store:
 * one session ends up with the key and the tasks, and it exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { recordWorker } from '@cleocode/core/orchestrate/worker-records';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CLI = join(import.meta.dirname, '../../../dist/cli/index.js');
const PROJECT = 'start-race';
const ROUNDS = 5;
/** Below init, so the harness running this suite is no ancestor of the CLI. */
const NEUTRAL = `/bin/sh -c 'while kill -0 "$0" 2>/dev/null; do sleep 0.01; done; "$@" 3>&-; echo $? >&3' $$ "$@" &`;
let root: string;

/** One `cleo` command as agent `lead` of one Claude conversation, on throwaway homes only. */
const cleo = (...args: string[]) => run([process.execPath, CLI, ...args]);

/** `argv` as one caller; `caller` overrides the conversation, agent and session it inherits. */
async function run(argv: string[], caller: NodeJS.ProcessEnv = {}, stdin = '') {
  const home = join(root, 'home');
  const child = spawn('/bin/sh', ['-c', NEUTRAL, 'neutral', ...argv], {
    cwd: root,
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      CLEO_HOME: home,
      CLAUDE_CODE_SESSION_ID: 'race-conversation',
      CLEO_AGENT_ID: 'lead',
      CLEO_WARM: '0',
      CLEO_NATIVE: '0',
      CLEO_AGENTMBX_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
      ...caller,
    },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  child.stdin?.end(stdin);
  const read = ['', '', '', ''];
  for (const fd of [1, 2, 3])
    child.stdio[fd]?.on('data', (chunk) => {
      read[fd] += chunk;
    });
  await once(child, 'close');
  const label = `${argv.join(' ')} [${read[3]?.trim()}]: ${read[1]}${read[2]}`;
  const last = read[1]?.trim().split('\n').at(-1) ?? '';
  return { code: Number(read[3]), label, body: last.startsWith('{') ? JSON.parse(last) : {} };
}

const helperStart = () =>
  cleo('session', 'start', '--scope', 'global', '--name', 'helper', '--agent', 'helper');

const query = (sql: string) => getNativeTasksDb(root)!.prepare(sql).all();

async function addTask(id: string) {
  const at = new Date().toISOString();
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleTask({
    id,
    title: `Work ${id}`,
    description: 'Fixture',
    status: 'pending',
    type: 'task',
    priority: 'high',
    createdAt: at,
    updatedAt: at,
  } as Task);
  return accessor;
}

/** A session of another conversation whose recorded process is gone, holding `taskId`. */
async function crash(id: string, taskId: string) {
  const accessor = await addTask(taskId);
  const at = new Date(Date.now() - 10 * 60_000).toISOString();
  await accessor.upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  } as Session);
  const key = `env:CLAUDE_CODE_SESSION_ID=${id}`;
  await bindTerminalToSession(id, root, [
    { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
    {
      key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${key}`,
      source: 'process',
      kind: 'harness',
    },
  ]);
  await accessor.claimTask(taskId, { sessionId: id, agentId: null, mode: 'acquire' });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-start-race-')));
  expect(spawnSync('git', ['init', '--quiet'], { cwd: root }).status).toBe(0);
  mkdirSync(join(root, '.cleo'));
  mkdirSync(join(root, 'home'));
  for (const key of ['CLEO_SESSION_ID', 'CLEO_AGENT_ID', 'CLAUDE_CODE_SESSION_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('CLEO_HOME', join(root, 'home'));
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Start race' }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: PROJECT }));
  await getTaskAccessor(root);
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it.each([
  'starts a task',
  'adopts a crashed session',
] as const)('leaves one existing holder when the lead %s during a helper’s start', async (work) => {
  for (let round = 0; round < ROUNDS; round++) {
    const taskId = `T${7000 + round}`;
    const orphan = `ses_2026010100000${round}_c4a5${round}0`;
    if (work === 'starts a task') await addTask(taskId);
    else await crash(orphan, taskId);

    const [lead, helper] = await Promise.all([
      work === 'starts a task' ? cleo('start', taskId) : cleo('claim', 'adopt', orphan),
      helperStart(),
    ]);
    const label = `round ${round}: ${lead.label}\n${helper.label}`;
    expect(lead.code, label).toBe(0);
    if (helper.code !== 0) expect(helper.body.error.codeName, label).toBe('E_SESSION_CONFLICT');

    const [bound] = query(
      "SELECT session_id AS id FROM session_terminal_bindings WHERE binding_key = 'env:CLAUDE_CODE_SESSION_ID=race-conversation|agent:lead'",
    );
    expect(
      helper.code === 0 ? helper.body.data.id : helper.body.error.details.activeSessionId,
      label,
    ).toBe(bound?.['id']);
    expect(
      query(
        `SELECT t.claimed_by_session AS holder, s.status FROM tasks_tasks t LEFT JOIN tasks_sessions s ON s.id = t.claimed_by_session WHERE t.id = '${taskId}'`,
      ),
      label,
    ).toEqual([{ holder: bound?.['id'], status: 'active' }]);
    const ended = await cleo('session', 'end');
    expect(ended.code, ended.label).toBe(0);
  }
}, 180_000);

/** T15876: `CLEO_SESSION_ID` is inherited by every child, so alone it proves nothing. */
describe('a caller that inherited the lead’s CLEO_SESSION_ID', () => {
  let lead: string;
  let intruder: NodeJS.ProcessEnv;
  const as = (caller: NodeJS.ProcessEnv, ...args: string[]) =>
    run([process.execPath, CLI, ...args], caller);
  const lease = () =>
    query("SELECT lease_expires_at AS at FROM tasks_tasks WHERE id = 'T7000'")[0]?.['at'];
  const beat = (caller: NodeJS.ProcessEnv) =>
    run(
      [process.execPath, CLI, 'hook', 'heavy-command', '--provider', 'claude-code'],
      caller,
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: root }),
    );

  beforeEach(async () => {
    await addTask('T7000');
    const started = await cleo('session', 'start', '--scope', 'global', '--agent', 'lead');
    expect(started.code, started.label).toBe(0);
    lead = started.body.data.id;
    const claimed = await cleo('start', 'T7000');
    expect(claimed.code, claimed.label).toBe(0);
    intruder = {
      CLAUDE_CODE_SESSION_ID: 'conv-F1',
      CLEO_AGENT_ID: 'intruder',
      CLEO_SESSION_ID: lead,
    };
  });

  it('never closes the lead’s worker record', async () => {
    await recordWorker(
      {
        instanceId: 'worker-1',
        agentId: 'lead',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: root,
        leadMailbox: null,
        taskId: 'T7000',
        sessionId: lead,
      },
      root,
    );
    const crossed = await as(intruder, 'orchestrate', 'worker-exit');
    expect(crossed.code, crossed.label).toBe(0);
    expect(crossed.body.data.data, crossed.label).toEqual({ record: null, emitted: false });
    expect(crossed.body.meta.sessionId, crossed.label).toBeUndefined();
    const own = await as({ CLEO_SESSION_ID: lead }, 'orchestrate', 'worker-exit');
    expect(own.body.data.data.emitted, own.label).toBe(true);
  });

  it('never renews the lead’s lease, and the hook stays quiet', async () => {
    const soon = new Date(Date.now() + 5 * 60_000).toISOString();
    query(`UPDATE tasks_tasks SET lease_expires_at = '${soon}' WHERE id = 'T7000' RETURNING id`);
    const crossed = await beat(intruder);
    expect(crossed.code, crossed.label).toBe(0);
    expect(lease(), crossed.label).toBe(soon);
    const own = await beat({ CLEO_SESSION_ID: lead });
    expect(Date.parse(String(lease())), own.label).toBeGreaterThan(Date.parse(soon));
  });

  it('runs its server under no session, listed and stoppable, and the lead’s under the lead', async () => {
    const serve = (caller: NodeJS.ProcessEnv, minutes: string) =>
      as(caller, ...['run', '--class', 'server', '--ttl-min', minutes, '--', '/bin/sleep', '600']);
    const listed = async (id: string) => {
      const list = await as(intruder, 'session', 'job', 'list', '--id', id);
      return list.body.data.jobs[0];
    };
    /** The job as recorded once its server has stopped, and proof that the server is gone. */
    const stopped = async (id: string) => {
      await vi.waitFor(async () => expect((await listed(id)).server.stoppedAt).not.toBeNull(), {
        timeout: 30_000,
        interval: 500,
      });
      const { server } = await listed(id);
      expect(() => process.kill(-server.serverPid, 0)).toThrow('ESRCH');
      return server.stopReason;
    };

    const limited = await serve(intruder, '0.05');
    expect(limited.code, limited.label).toBe(0);
    const { job, notice } = limited.body.data;
    expect(job.sessionId, limited.label).toBe('');
    expect(notice).toContain(`No session owns this job: ${lead} is another caller's session`);
    expect((await listed(job.id)).id).toBe(job.id);
    expect(await stopped(job.id)).toBe('ttl');

    const kept = await serve(intruder, '5');
    const kill = /stop it with 'kill (\d+)'/.exec(kept.body.data.notice)?.[1];
    await vi.waitFor(
      async () => expect((await listed(kept.body.data.job.id)).server.serverPid).not.toBeNull(),
      { timeout: 30_000 },
    );
    process.kill(Number(kill), 'SIGTERM');
    expect(await stopped(kept.body.data.job.id)).toBe('dispatch-ended');

    const own = await serve({ CLEO_SESSION_ID: lead }, '0.05');
    expect(own.body.data.job.sessionId, own.label).toBe(lead);
    expect(own.body.data.notice, own.label).toBeUndefined();
    await stopped(own.body.data.job.id);

    const nobody = await serve(
      { CLAUDE_CODE_SESSION_ID: 'conv-F2', CLEO_AGENT_ID: undefined },
      '1',
    );
    expect(nobody.body.error?.message, nobody.label).toContain('No bound session');
  }, 120_000);

  it('is not audited as the lead when it requests a review', async () => {
    const asked = await as(
      intruder,
      ...['review', 'request', '1', '--task', 'T7000', '--reviewer', 'someone'],
    );
    expect(
      query("SELECT session_id FROM tasks_audit_log WHERE action LIKE '%review%request%'"),
      asked.label,
    ).toEqual([{ session_id: null }]);
    expect(asked.body.meta?.sessionId, asked.label).toBeUndefined();
  }, 60_000);

  it('a script with neither an agent nor a conversation id acts in the session it names', async () => {
    const script = {
      CLAUDE_CODE_SESSION_ID: undefined,
      CLEO_AGENT_ID: undefined,
      CLEO_SESSION_ID: lead,
    };
    const noted = await as(script, 'update', 'T7000', '--note', 'from a script');
    expect(noted.code, noted.label).toBe(0);
    expect(noted.body.meta.sessionId, noted.label).toBe(lead);
  });

  it.each([
    ['the session id', { CLEO_AGENT_ID: 'intruder' }],
    ['the session id and the agent name', { CLEO_AGENT_ID: 'lead' }],
    ['the session id, with no agent name', { CLEO_AGENT_ID: undefined }],
    ['only the agent name', { CLEO_AGENT_ID: 'lead', CLEO_SESSION_ID: undefined }],
  ])(
    'is told commands that work as printed after inheriting %s',
    async (_, over) => {
      const caller = { ...intruder, ...over };
      await addTask('T7001');
      if (!('CLEO_SESSION_ID' in over)) {
        const refused = await as(caller, 'update', 'T7000', '--note', 'crossed');
        expect(refused.code, refused.label).not.toBe(0);
        await follow(refused.body.error.fix);
        return;
      }
      const bare = await as(caller, 'session', 'start', '--scope', 'global');
      const refused = bare.code ? bare : await as(caller, 'update', 'T7000', '--note', 'crossed');
      expect(refused.code, refused.label).not.toBe(0);
      await follow(refused.body.error.fix);

      /** Runs every quoted command of `fix` in one shell, then writes from that shell. */
      async function follow(fix: string) {
        const commands = [...fix.matchAll(/run '(.+?)'(?=[.,])/g)].map((m) => m[1]);
        expect(commands.length, fix).toBeGreaterThan(0);
        const script = `cleo() { '${process.execPath}' '${CLI}' "$@"; }\n${commands.join(' &&\n')} &&\ncleo start T7001`;
        const followed = await run(['/bin/sh', '-c', script], caller);
        expect(followed.code, `${fix}\n${followed.label}`).toBe(0);
        expect(followed.body.meta.sessionId, followed.label).toBeTruthy();
        expect(followed.body.meta.sessionId, followed.label).not.toBe(lead);
        expect(query('SELECT claimed_by_session AS by FROM tasks_tasks ORDER BY id')).toEqual([
          { by: lead },
          { by: followed.body.meta.sessionId },
        ]);
      }
    },
    60_000,
  );
});
