/**
 * T15876: a helper that inherited the lead's agent name starts a session while the
 * lead starts a task or adopts a crashed session. Real CLI processes on one store:
 * one session ends up with the key and the tasks, and it exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { recordWorker } from '@cleocode/core/orchestrate/worker-records';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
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
  return {
    code: Number(read[3]),
    label,
    out: read[1] ?? '',
    err: read[2] ?? '',
    body: last.startsWith('{') ? JSON.parse(last) : {},
  };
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

/**
 * T15876: `session start --agent worker` in the lead's conversation. An older release moved the
 * conversation to the worker without a word; `bindTerminalToSession` alone still writes those rows.
 */
describe('a worker that starts by name only in the lead’s conversation', () => {
  const LEAD = 'ses_20260101000000_aaaaaa';
  const WORKER = 'ses_20260101000100_bbbbbb';
  const conversation = 'env:CLAUDE_CODE_SESSION_ID=race-conversation';
  const provider = {
    key: conversation,
    source: 'CLAUDE_CODE_SESSION_ID',
    kind: 'provider',
  } as const;
  const deadHarness = {
    key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${conversation}`,
    source: 'process',
    kind: 'harness',
  } as const;
  const plain = { CLEO_AGENT_ID: undefined };
  /** Shell text as CLEO printed it, run in one harness process; the next call has restarted. */
  const shell = (text: string, caller: NodeJS.ProcessEnv = {}, program = 'claude') =>
    run([join(root, program), '-c', `${text}; exit $?`], {
      ...plain,
      PATH: `${root}/bin:${process.env['PATH']}`,
      ...caller,
    });
  const cli = (...args: string[]) => shell(`cleo ${args.map((arg) => `'${arg}'`).join(' ')}`);
  const write = ['update', 'T7000', '--note', 'plain write'];
  type Result = Awaited<ReturnType<typeof cli>>;
  const line = (result: Result, code: string): string | undefined =>
    result.body.meta?.warnings?.find((w: { code: string }) => w.code === code)?.message;
  const notes = () => query("SELECT notes_json AS n FROM tasks_tasks WHERE id = 'T7000'")[0]?.['n'];
  const session = (id: string) =>
    query(`SELECT status FROM tasks_sessions WHERE id = '${id}'`)[0]?.['status'];
  const holder = (task: string) =>
    query(`SELECT claimed_by_session AS id FROM tasks_tasks WHERE id = '${task}'`)[0]?.['id'];

  async function insert(id: string, name: string | null, at: number, notes?: string[]) {
    const time = new Date(at).toISOString();
    await (await getTaskAccessor(root)).upsertSingleSession({
      id,
      name: name ?? id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: time,
      lastActivity: time,
      ...(name && { agentHandle: name, agentIdentifier: name }),
      ...(notes && { notes }),
    } as Session);
  }
  const claim = async (task: string, sessionId: string) =>
    (await getTaskAccessor(root)).claimTask(task, { sessionId, agentId: null, mode: 'acquire' });

  /** A store as an older release left it: the worker's start moved the conversation. */
  async function taken(lead: 'bound' | 'unbound' | 'implicit') {
    const now = Date.now();
    const implicit = lead === 'implicit';
    await insert(
      LEAD,
      implicit ? null : 'lead',
      now - 120_000,
      implicit ? ['[implicit-start]'] : undefined,
    );
    if (lead !== 'unbound') await bindTerminalToSession(LEAD, root, [provider, deadHarness]);
    await insert(WORKER, 'worker', now - 60_000);
    await bindTerminalToSession(WORKER, root, [provider, deadHarness]);
    await claim('T7001', WORKER);
  }

  /** The lead switches back, restarts and writes; the worker keeps its session and its claim. */
  async function leadSwitchesBack(command: string, lead = LEAD, from: typeof shell = shell) {
    const back = await from(`${command} && cleo ${write.slice(0, 3).join(' ')} back`);
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(lead);
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await from("cleo update T7000 --note 'plain write'");
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    }
  }
  function workerIsIntact(worker = WORKER) {
    expect(session(worker)).toBe('active');
    expect(holder('T7001')).toBe(worker);
  }

  beforeEach(async () => {
    await addTask('T7000');
    await addTask('T7001');
    for (const program of ['claude', 'codex', 'kimi', 'agy'])
      symlinkSync('/bin/bash', join(root, program));
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/cleo'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, {
      mode: 0o755,
    });
  });

  it('refuses a plain write after an older start took it from a live lead', async () => {
    await taken('bound');
    for (let restart = 0; restart < 2; restart++) {
      const audits = query('SELECT count(*) AS n FROM tasks_audit_log');
      const bindings = query('SELECT * FROM session_terminal_bindings ORDER BY binding_key');
      const refused = await cli(...write);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.body.error.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message).toContain(`${LEAD} (agent 'lead')`);
      expect(refused.body.error.message).toContain(`${WORKER} (agent 'worker', holds T7001)`);
      expect(notes(), refused.label).not.toContain('plain write');
      expect(query('SELECT count(*) AS n FROM tasks_audit_log')).toEqual(audits);
      expect(query('SELECT * FROM session_terminal_bindings ORDER BY binding_key')).toEqual(
        bindings,
      );
    }
    const end = await cli('session', 'end');
    expect(end.code, end.label).not.toBe(0);
    for (const read of [
      ['session', 'status'],
      ['show', 'T7000'],
    ]) {
      const disputed = await cli(...read);
      expect(disputed.code, disputed.label).toBe(0);
      expect(line(disputed, 'W_SESSION_DISPUTED'), disputed.label).toContain(LEAD);
    }

    const { fix } = (await cli(...write)).body.error;
    const asWorker = /put '(export [^']+)' before/.exec(fix)?.[1];
    const worker = await shell(`${asWorker}; cleo ${write.slice(0, 3).join(' ')} mine`);
    expect(worker.code, worker.label).toBe(0);
    expect(worker.body.meta.sessionId, worker.label).toBe(WORKER);
    await leadSwitchesBack(/run '(cleo session resume [^']+)'/.exec(fix)?.[1] ?? '');
    const still = await shell(`${asWorker}; cleo ${write.slice(0, 3).join(' ')} mine`);
    expect(still.body.meta?.sessionId, still.label).toBe(WORKER);
    workerIsIntact();
  }, 180_000);

  it('names who it acts as when the lead was never bound, in every output mode', async () => {
    await taken('unbound');
    const json = await cli(...write);
    expect(json.code, json.label).toBe(0);
    const text = line(json, 'W_SESSION_ACTING');
    expect(text, json.label).toBe(
      `Acting as agent 'worker' in session ${WORKER}. If that is not you, run 'cleo session list --status active', then 'cleo session resume <id>'. With no session of your own there, run 'cleo session start --agent <your name>' and put 'export CLEO_AGENT_ID=<your name>' before every later cleo command.`,
    );
    const quiet = await cli(...write, '--quiet');
    expect(line(quiet, 'W_SESSION_ACTING'), quiet.label).toBe(text);
    expect(quiet.err).toBe('');
    const field = await cli(...write, '--field', '/data/count');
    expect(field.out, field.label).toBe('1\n');
    // Each call here is a new harness process, so the restart notice is on stderr too.
    expect(field.err, field.label).toContain(`warning: ${text}\n`);
    for (const [mode, out] of [
      [['--field', '/data/count'], '1\n'],
      [['--output', 'id'], 'T7000\n'],
      [['--output', 'count'], '1\n'],
    ] as const) {
      const scalar = await cli(...write, ...mode, '--quiet');
      expect(scalar.out, scalar.label).toBe(out);
      expect(scalar.err, scalar.label).toBe(`warning: ${text}\n`);
    }
    const list = await shell('cleo session list --status active --output id');
    expect(list.out, list.label).toContain(LEAD);
    await leadSwitchesBack(`cleo session resume ${LEAD}`);
    workerIsIntact();
  }, 180_000);

  it.each([
    ['no claim', undefined],
    ['an expired claim', -60_000],
    ['a live claim', 600_000],
  ] as const)(
    'treats an automatic session with %s by what it holds',
    async (_label, lease) => {
      await taken('implicit');
      if (lease !== undefined) {
        await claim('T7000', LEAD);
        const until = new Date(Date.now() + lease).toISOString();
        query(
          `UPDATE tasks_tasks SET lease_expires_at = '${until}' WHERE id = 'T7000' RETURNING id`,
        );
      }
      const wrote = await cli(...write);
      if (lease && lease > 0) {
        expect(wrote.body.error?.codeName, wrote.label).toBe('E_SESSION_UNBOUND');
        expect(wrote.body.error.message).toContain(`${LEAD} (started automatically, holds T7000)`);
      } else {
        expect(wrote.code, wrote.label).toBe(0);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
          `run 'cleo session resume ${LEAD}'`,
        );
      }
      await leadSwitchesBack(`cleo session resume ${LEAD}`);
      workerIsIntact();
    },
    180_000,
  );

  it('leaves the lead alone when the worker also set CLEO_AGENT_ID', async () => {
    const lead = await cli('session', 'start', '--agent', 'lead');
    const worker = await run([process.execPath, CLI, 'session', 'start', '--agent', 'worker'], {
      CLEO_AGENT_ID: 'worker',
    });
    expect(worker.code, worker.label).toBe(0);
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await cli(...write);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    }
  }, 120_000);

  it('never takes the conversation from a live lead, for the first worker or the second', async () => {
    const started = await cli('session', 'start', '--agent', 'lead');
    expect(started.code, started.label).toBe(0);
    const lead = started.body.data.id;
    for (const [name, task] of [
      ['worker', 'T7001'],
      ['second worker', 'T7002'],
    ] as const) {
      if (task === 'T7002') await addTask(task);
      const worker = await cli('session', 'start', '--agent', name);
      expect(worker.code, worker.label).toBe(0);
      expect(line(worker, 'W_SESSION_CONVERSATION'), worker.label).toContain(
        `this conversation stays with ${lead} (agent 'lead')`,
      );
      const claimed = await shell(`${worker.body.data.exportCommand}; cleo claim ${task}`);
      expect(claimed.code, claimed.label).toBe(0);
      expect(holder(task), claimed.label).toBe(worker.body.data.id);
      for (let restart = 0; restart < 2; restart++) {
        const wrote = await cli(...write);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
      }
      expect(session(worker.body.data.id)).toBe('active');
      expect(holder(task)).toBe(worker.body.data.id);
    }
  }, 180_000);

  it.each([
    'no claim',
    'an expired claim',
    'a live claim',
  ] as const)('starts by name after an automatic session with %s', async (state) => {
    const first = await cli(...write);
    const automatic = first.body.meta.sessionId;
    expect(automatic, first.label).toBeTruthy();
    if (state !== 'no claim') {
      const claimed = await cli('claim', 'T7000');
      expect(claimed.code, claimed.label).toBe(0);
    }
    if (state === 'an expired claim')
      query(
        "UPDATE tasks_tasks SET lease_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = 'T7000' RETURNING id",
      );
    const started = await cli('session', 'start', '--agent', 'worker');
    expect(started.code, started.label).toBe(0);
    const worker = started.body.data.id;
    await claim('T7001', worker);
    const said = line(started, 'W_SESSION_CONVERSATION') ?? '';
    expect(said, started.label).toContain(`'cleo session resume ${automatic}'`);
    const wrote = await cli(...write);
    expect(wrote.code, wrote.label).toBe(0);
    if (state === 'a live claim') {
      expect(said).toContain(`${automatic} (started automatically, holds T7000)`);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(automatic);
      const named = /put '(export [^']+)' before/.exec(said)?.[1];
      const asWorker = await shell(`${named}; cleo update T7001 --note mine`);
      expect(asWorker.body.meta?.sessionId, asWorker.label).toBe(worker);
    } else {
      expect(wrote.body.meta.sessionId, wrote.label).toBe(worker);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
        `run 'cleo session resume ${automatic}'`,
      );
    }
    await leadSwitchesBack(`cleo session resume ${automatic}`, automatic);
    workerIsIntact(worker);
  }, 180_000);

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID'],
    ['codex', 'CODEX_THREAD_ID'],
    ['kimi', 'KIMI_CODE_SESSION_ID'],
    ['agy', 'ANTIGRAVITY_CONVERSATION_ID'],
  ])(
    'names the crashed lead and lets it take a fresh %s conversation back',
    async (program, id) => {
      const started = await shell('cleo session start --agent lead', {
        CLAUDE_CODE_SESSION_ID: 'race-earlier',
      });
      expect(started.code, started.label).toBe(0);
      const lead = started.body.data.id;
      const caller = { CLAUDE_CODE_SESSION_ID: undefined, [id]: 'race-fresh' };
      const fresh = (text: string) => shell(text, caller, program);
      const worker = (await fresh('cleo session start --agent worker')).body.data.id;
      const claimed = await shell(
        'cleo claim T7001',
        { ...caller, CLEO_SESSION_ID: worker },
        program,
      );
      expect(claimed.code, claimed.label).toBe(0);
      for (let restart = 0; restart < 2; restart++) {
        const wrote = await fresh('cleo update T7000 --note mine');
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(worker);
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
          `Acting as agent 'worker' in session ${worker}. If that is not you, run 'cleo session resume ${lead}' to act as ${lead} (agent 'lead')`,
        );
      }
      await leadSwitchesBack(`cleo session resume ${lead}`, lead, fresh);
      workerIsIntact(worker);
      const still = await shell(
        'cleo update T7001 --note mine',
        { ...caller, CLEO_SESSION_ID: worker },
        program,
      );
      expect(still.body.meta?.sessionId, still.label).toBe(worker);
      expect(line(still, 'W_SESSION_ACTING'), still.label).toBeUndefined();
    },
    180_000,
  );

  it('continues a crashed lead whose id is still exported, and leaves the worker its conversation', async () => {
    const started = await shell('cleo session start --agent lead', {
      CLAUDE_CODE_SESSION_ID: 'race-earlier',
    });
    const lead = started.body.data.id;
    const worker = (await cli('session', 'start', '--agent', 'worker')).body.data.id;
    const exported = (text: string) => shell(text, { CLEO_SESSION_ID: lead });
    const refused = await exported('cleo update T7000 --note mine');
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(refused.body.error.fix).toContain(`run 'cleo session resume ${lead}'`);
    await leadSwitchesBack(`cleo session resume ${lead}`, lead, exported);
    const plainly = await cli(...write);
    expect(plainly.body.meta.sessionId, plainly.label).toBe(worker);
  }, 180_000);

  it.each([
    'live',
    'unknown',
  ] as const)('never takes a session whose own conversation is %s', async (state) => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const key = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    const at = readProcessEntry(process.pid)?.startedAt;
    expect(at).toBeTruthy();
    await bindTerminalToSession(LEAD, root, [
      { key, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      ...(state === 'live'
        ? [
            {
              key: `harness:claude:${process.pid}@${at}|${key}`,
              source: 'process',
              kind: 'harness',
            } as const,
          ]
        : []),
    ]);
    // A worker in its own conversation hears nothing of a lead that may still run.
    await cli('session', 'start', '--agent', 'worker');
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    const held = `SELECT * FROM session_terminal_bindings WHERE session_id = '${LEAD}' ORDER BY binding_key`;
    const bindings = query(held);
    for (const caller of [{}, { CLEO_SESSION_ID: LEAD }, { CLEO_AGENT_ID: 'lead' }]) {
      const refused = await shell(`cleo session resume ${LEAD}`, caller);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.body.error.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.fix, refused.label).not.toContain('cleo session resume');
    }
    expect(query(held)).toEqual(bindings);
  }, 180_000);

  it('gives a lead that has no session one of its own with the printed command', async () => {
    await insert(WORKER, 'worker', Date.now() - 60_000);
    await bindTerminalToSession(WORKER, root, [provider, deadHarness]);
    await claim('T7001', WORKER);
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(
      "run 'cleo session start --agent <your name>' and put 'export CLEO_AGENT_ID=<your name>'",
    );
    const started = await cli('session', 'start', '--agent', 'lead');
    expect(started.code, started.label).toBe(0);
    const lead = started.body.data.id;
    const named = (text: string) => shell(text, { CLEO_AGENT_ID: 'lead' });
    await leadSwitchesBack('true', lead, named);
    workerIsIntact();
    // The crash after that is recoverable too: the start recorded its process.
    const later = await shell(`cleo session resume ${lead}`, {
      CLAUDE_CODE_SESSION_ID: 'race-later',
    });
    expect(later.code, later.label).toBe(0);
  }, 180_000);

  it('does not trust the check of a holder the conversation has since moved from', async () => {
    const lead = (await cli('session', 'start', '--agent', 'lead')).body.data.id;
    await insert(WORKER, 'worker', Date.now() + 1000);
    await claim('T7001', WORKER);
    // Another release writes the row without knowing the mark.
    query(
      `INSERT INTO session_terminal_bindings (binding_key, key_source, key_kind, session_id, bound_by_provider, bound_at) SELECT binding_key || '|session:' || session_id, key_source, key_kind, session_id, bound_by_provider, bound_at FROM session_terminal_bindings WHERE binding_key = '${conversation}' RETURNING session_id`,
    );
    query(
      `UPDATE session_terminal_bindings SET session_id = '${WORKER}' WHERE binding_key NOT LIKE '%|session:%' RETURNING session_id`,
    );
    const refused = await cli(...write);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    await leadSwitchesBack(`cleo session resume ${lead}`, lead);
    workerIsIntact();
  }, 180_000);

  it('asks nothing of a worker in a conversation of its own', async () => {
    const started = await cli('session', 'start', '--agent', 'worker');
    expect(started.code, started.label).toBe(0);
    expect(line(started, 'W_SESSION_CONVERSATION'), started.label).toBeUndefined();
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await cli(...write);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(started.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    }
  }, 120_000);
});
