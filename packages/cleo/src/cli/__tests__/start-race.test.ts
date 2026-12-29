/**
 * T15876: a helper that inherited the lead's agent name starts a session while the
 * lead starts a task or adopts a crashed session. Real CLI processes on one store:
 * one session ends up with the key and the tasks, and it exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { recordWorker } from '@cleocode/core/orchestrate/worker-records';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import {
  bindTerminalToSession,
  isSessionProvenGone,
  sessionsHeldByBindings,
} from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { buildFreshAcRows } from '@cleocode/core/tasks/ac-table';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PACKAGE = join(import.meta.dirname, '../../..');
const CLI = join(PACKAGE, 'dist/cli/index.js');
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
  // The shell may exit before it reads.
  child.stdin?.on('error', () => {});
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
    for (const program of 'claude codex kimi agy gemini cursor-agent opencode plainsh'.split(' '))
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
    // Every print offers this caller the same free name.
    const text = line(json, 'W_SESSION_ACTING') ?? '';
    expect(text.replaceAll(/agent-[0-9a-f]{6}/g, 'agent-new'), json.label).toBe(
      `Acting as agent 'worker' in session ${WORKER}. If that is not you, run 'cleo session list --status active' and resume your own session by its id. With no session of your own there, run 'export CLEO_AGENT_ID=agent-new && cleo session start --agent agent-new'. In a harness that starts a new shell for every command, put 'export CLEO_AGENT_ID=agent-new' before every later cleo command.`,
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
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("Acting as agent 'lead'");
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
        expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("Acting as agent 'lead'");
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

  it('hands a crashed lead whose id is still exported over by a resume only', async () => {
    const started = await shell('cleo session start --agent lead', {
      CLAUDE_CODE_SESSION_ID: 'race-earlier',
    });
    const lead = started.body.data.id;
    const worker = (await cli('session', 'start', '--agent', 'worker')).body.data.id;
    const exported = (text: string) => shell(text, { CLEO_SESSION_ID: lead });
    // Changed by T16276: a helper inherits the id too, so it no longer hands the session over.
    const refused = await exported('cleo update T7000 --note inherited');
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${lead}'`);
    expect(notes()).not.toContain('inherited');
    const plainly = await cli(...write);
    expect(plainly.body.meta.sessionId, plainly.label).toBe(worker);
    await leadSwitchesBack(`cleo session resume ${lead}`, lead, exported);
    expect(session(worker)).toBe('active');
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
    // CLEO cannot tell who types here after a start by name only: it names the actor, not the lead.
    await cli('session', 'start', '--agent', 'worker');
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("agent 'worker'");
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).not.toContain(LEAD);
    const held = `SELECT * FROM session_terminal_bindings WHERE session_id = '${LEAD}' ORDER BY binding_key`;
    const bindings = query(held);
    const named = { CLEO_AGENT_ID: 'lead' };
    for (const caller of [{}, { CLEO_SESSION_ID: LEAD }, { CLEO_AGENT_ID: 'worker' }, named]) {
      const refused = await shell(`cleo session resume ${LEAD}`, caller);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.body.error.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      const { fix } = refused.body.error;
      if (state === 'unknown' && caller === named) {
        // Changed by T16097: v2026.12.19 stored a lead started with only `--agent` exactly like
        // this, without a process. Nothing can ever prove its crash, so without a bounded wait the
        // returned lead is locked out for good. It is still refused now.
        const wait = /'cleo session resume (\S+)' in (\d+) seconds, or reopen the same conv/.exec(
          fix,
        );
        expect(wait?.[1], refused.label).toBe(LEAD);
        expect(Number(wait?.[2]), refused.label).toBeGreaterThan(0);
        expect(Number(wait?.[2]), refused.label).toBeLessThanOrEqual(300);
      } else expect(fix, refused.label).not.toContain('cleo session resume');
    }
    expect(query(held)).toEqual(bindings);
  }, 180_000);

  it('gives a lead that has no session one of its own with the printed command', async () => {
    await insert(WORKER, 'worker', Date.now() - 60_000);
    await bindTerminalToSession(WORKER, root, [provider, deadHarness]);
    await claim('T7001', WORKER);
    const wrote = await cli(...write);
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toMatch(
      /run 'export CLEO_AGENT_ID=(\S+) && cleo session start --agent \1'/,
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

  /** Every quoted shell command of a refusal or warning, as printed. */
  const printed = (text: string) =>
    [...text.matchAll(/'((?:unset [A-Z_ ]+ && |export [^']*&& )*cleo [^']+)'/g)].map(
      ([, command = '']) => command,
    );

  it('lets a worker act by its session id alone in the lead’s process, but not a second copy', async () => {
    // One harness process: the lead's, in which the worker started by name.
    const start = 'cleo session start --field /data/id --agent';
    const byId = 'CLEO_SESSION_ID=$id cleo';
    // No start inside $(…): that forks a second process of the harness.
    const both = `${start} lead >&2 && ${start} worker > worker.id && read id < worker.id && export id && ${byId} claim T7001 >&2 && ${byId} update T7000 --note first`;
    const worked = await shell(both);
    expect(worked.code, worked.label).toBe(0);
    const worker = worked.body.meta.sessionId;
    expect(holder('T7001')).toBe(worker);
    expect(query(`SELECT agent_handle AS a FROM tasks_sessions WHERE id = '${worker}'`)).toEqual([
      { a: 'worker' },
    ]);

    // Beside that live process, another one of the same conversation is a real second copy.
    const copied = await shell(
      `id=${worker}; export id; ${byId} session resume $id >&2 && '${join(root, 'claude')}' -c "${byId} update T7000 --note second; exit \\$?"`,
    );
    expect(copied.code, copied.label).not.toBe(0);
    expect(copied.body.error?.codeName ?? copied.body.error?.code, copied.label).toMatch(
      /E_SESSION_(DUPLICATE_HOLDER|AMBIGUOUS)/,
    );
    expect(notes()).not.toContain('second');
  }, 180_000);

  /** A lead whose session lives in a linked worktree crashed; then someone wrote there without a name. */
  async function crashInWorktree() {
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
    expect(git('commit', '-q', '--no-verify', '--allow-empty', '-m', 'x').status).toBe(0);
    expect(git('worktree', 'add', '-q', join(root, 'wt'), '-b', 'wt').status).toBe(0);
    const there = `cd '${join(root, 'wt')}'`;
    const started = await shell(
      `${there} && cleo session start --agent lead >&2 && cleo claim T7001`,
      { CLEO_AGENT_ID: 'lead' },
    );
    expect(started.code, started.label).toBe(0);
    const lead = holder('T7001');
    const nobody = { CLAUDE_CODE_SESSION_ID: undefined };
    const stray = await shell(`${there} && cleo update T7000 --note stray`, nobody, 'plainsh');
    expect(stray.code, stray.label).toBe(0);
    expect(stray.body.meta.sessionId, stray.label).not.toBe(lead);
    return { lead, there };
  }

  it.each([
    ['a plain shell', 'plainsh', undefined],
    ['a new conversation', 'claude', 'race-new'],
  ])(
    'gives a crashed lead its worktree session back in %s, after a write without a name there',
    async (_where, program, conversationId) => {
      const { lead, there } = await crashInWorktree();
      // As in v2026.12.19: the first write gets a session of its own, and the resume leaves it.
      const back = await shell(
        `${there} && cleo update T7000 --note first >&2 && cleo session resume ${lead} >&2 && cleo update T7001 --note back`,
        { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: conversationId },
        program,
      );
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(lead);
      expect(holder('T7001')).toBe(lead);

      // The session it left, still active under its name, does not block it after the next crash.
      const again = await shell(
        `${there} && cleo session resume ${lead} >&2 && cleo update T7001 --note again`,
        { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: 'race-third' },
      );
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(lead);
    },
    180_000,
  );

  it('keeps a running lead in its session that an older release resumed beside the dead conversation', async () => {
    const named = { CLEO_AGENT_ID: 'lead' };
    const crashed = await shell('cleo session start --agent lead >&2 && cleo claim T7001', named);
    expect(crashed.code, crashed.label).toBe(0);
    const lead = holder('T7001');
    const dead = query('SELECT * FROM session_terminal_bindings ORDER BY rowid DESC');
    const running = shell(
      `cleo session resume ${lead} >&2 && touch up; while [ ! -e go ]; do sleep 0.1; done; cleo update T7001 --note upgraded >&2 && cleo session resume ${lead} >&2 && touch back; while [ ! -e done ]; do sleep 0.1; done; cleo update T7001 --note still`,
      { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' },
    );
    try {
      await vi.waitFor(() => expect(existsSync(join(root, 'up'))).toBe(true), 60_000);
      // v2026.12.19 left these rows in place, ahead of the new ones.
      for (const row of dead)
        query(
          `INSERT INTO session_terminal_bindings (rowid, ${Object.keys(row).join(', ')}) SELECT min(rowid) - 1, ${Object.values(
            row,
          )
            .map((value) => (typeof value === 'number' ? value : `'${value}'`))
            .join(', ')} FROM session_terminal_bindings RETURNING session_id`,
        );
      // Before and after the lead's own resume, a second live process of its conversation gets nothing.
      const refuseCopy = async () => {
        for (const command of [`session resume ${lead}`, 'update T7001 --note copy']) {
          const copy = await shell(`cleo ${command}`, {
            ...named,
            CLAUDE_CODE_SESSION_ID: 'race-second',
          });
          expect(copy.code, copy.label).not.toBe(0);
        }
      };
      await refuseCopy();
      writeFileSync(join(root, 'go'), '');
      await vi.waitFor(() => expect(existsSync(join(root, 'back'))).toBe(true), 60_000);
      await refuseCopy();
    } finally {
      writeFileSync(join(root, 'go'), '');
      writeFileSync(join(root, 'done'), '');
    }
    const wrote = await running;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
    // The same conversation in a new process returns by itself.
    const restarted = await shell('cleo update T7001 --note restarted', {
      ...named,
      CLAUDE_CODE_SESSION_ID: 'race-second',
    });
    expect(restarted.code, restarted.label).toBe(0);
    expect(restarted.body.meta.sessionId, restarted.label).toBe(lead);
  }, 180_000);

  it('keeps a running lead’s session from a plain shell that gives only its name (T16018)', async () => {
    const { lead, there } = await crashInWorktree();
    const named = { CLEO_AGENT_ID: 'lead' };
    const byName = { ...named, CLAUDE_CODE_SESSION_ID: undefined };
    const rows = () =>
      query(
        `SELECT * FROM session_terminal_bindings WHERE session_id = '${lead}' ORDER BY rowid DESC`,
      );
    const crashed = rows();
    // v2026.12.19 stored the worktree and name of a plain shell that resumed, but no process.
    const visit = await shell(`${there} && cleo session resume ${lead}`, byName, 'plainsh');
    expect(visit.code, visit.label).toBe(0);
    const left = [
      ...rows().filter((row) => String(row['binding_key']).endsWith('/wt|agent:lead')),
      ...crashed,
    ];
    expect(left.length).toBe(crashed.length + 1);
    const running = shell(
      `${there} && cleo session resume ${lead} >&2 && echo $$ > '${root}/up'; while [ ! -e '${root}/go' ]; do sleep 0.1; done; cleo update T7001 --note still`,
      { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' },
    );
    const take = (command: string) => shell(`${there} && cleo ${command}`, byName, 'plainsh');
    try {
      await vi.waitFor(
        () => expect(readFileSync(join(root, 'up'), 'utf8')).toMatch(/\d+\n/),
        60_000,
      );
      const pid = readFileSync(join(root, 'up'), 'utf8').trim();
      for (const row of left)
        query(
          `INSERT OR IGNORE INTO session_terminal_bindings (rowid, ${Object.keys(row).join(', ')}) SELECT min(rowid) - 1, ${Object.values(
            row,
          )
            .map((value) => (typeof value === 'number' ? value : `'${value}'`))
            .join(', ')} FROM session_terminal_bindings RETURNING session_id`,
        );
      const before = rows();
      expect(String(before.at(-1)?.['binding_key'])).not.toContain('race-second');
      for (const command of ['update T7001 --note taken', `session resume ${lead}`]) {
        const refused = await take(command);
        expect(refused.code, refused.label).not.toBe(0);
        expect(refused.body.error.message, refused.label).toContain(`(pid ${pid})`);
      }
      expect(rows()).toEqual(before);
    } finally {
      writeFileSync(join(root, 'go'), '');
    }
    const wrote = await running;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
    // With the lead gone too, the same shell gets the session, as in v2026.12.19.
    const back = await take(`session resume ${lead} >&2 && cleo update T7001 --note back`);
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(lead);
  }, 180_000);

  describe('T16097: a lead that v2026.12.19 stored with its conversation and name only', () => {
    const named = { CLEO_AGENT_ID: 'lead' };
    const second = { ...named, CLAUDE_CODE_SESSION_ID: 'race-second' };
    const until = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
    const seen = (name: string) =>
      vi.waitFor(() => expect(existsSync(join(root, name))).toBe(true), 60_000);

    /** v2026.12.19 kept the agent row with `CLEO_AGENT_ID` set, else the conversation's own. */
    async function startUnder19(caller: NodeJS.ProcessEnv = named) {
      const agent = caller === named;
      const started = await shell(
        'cleo session start --agent lead >&2 && cleo claim T7001',
        caller,
      );
      expect(started.code, started.label).toBe(0);
      query(
        `DELETE FROM session_terminal_bindings WHERE key_kind <> '${agent ? 'agent' : 'provider'}' RETURNING session_id`,
      );
      expect(query('SELECT binding_key AS k FROM session_terminal_bindings')).toEqual([
        { k: agent ? `${conversation}|agent:lead` : conversation },
      ]);
      return String(holder('T7001'));
    }

    it.each([
      ['CLEO_AGENT_ID', named, named],
      ['only --agent', {}, {}],
      ['only --agent, then CLEO_AGENT_ID', {}, named],
    ])(
      'started with %s, returns after a crash once it wrote by its id, and is protected while it runs',
      async (_, caller, writer) => {
        const lead = await startUnder19(caller);
        const running = shell(
          `cleo update T7001 --note upgraded >&2 && echo $$ > pid && touch up; ${until('go')}; cleo update T7001 --note still`,
          { ...writer, CLEO_SESSION_ID: lead },
        );
        try {
          await seen('up');
          const refused = await shell(`cleo session resume ${lead}`, second);
          expect(refused.code, refused.label).not.toBe(0);
          const pid = readFileSync(join(root, 'pid'), 'utf8').trim();
          expect(refused.body.error.message, refused.label).toContain(`(pid ${pid})`);
        } finally {
          writeFileSync(join(root, 'go'), '');
        }
        const wrote = await running;
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        const back = await shell(
          `cleo session resume ${lead} >&2 && cleo update T7001 --note back`,
          second,
        );
        expect(back.code, back.label).toBe(0);
        expect(back.body.meta.sessionId, back.label).toBe(lead);
      },
      180_000,
    );

    it.each([
      ['CLEO_AGENT_ID', named],
      ['only --agent', {}],
    ])(
      'started with %s, returns after 5 quiet minutes without a process on record, and its earlier copy is refused',
      async (_, caller) => {
        const lead = await startUnder19(caller);
        const early = await shell(`cleo session resume ${lead}`, second);
        expect(early.code, early.label).not.toBe(0);
        expect(early.body.error.fix, early.label).toMatch(
          new RegExp(
            `'cleo session resume ${lead}' in \\d+ seconds, or reopen the same conversation`,
          ),
        );
        const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
        query(
          `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
        );
        const other = await shell(`cleo session resume ${lead}`, {
          ...second,
          CLEO_AGENT_ID: 'worker',
        });
        expect(other.code, other.label).not.toBe(0);
        const copy = shell(`${until('go')}; cleo update T7001 --note copy`, {
          ...caller,
          CLEO_SESSION_ID: lead,
        });
        const back = shell(
          `cleo session resume ${lead} > resumed.json; touch go; ${until('done')}; cleo update T7001 --note back`,
          second,
        );
        try {
          const refused = await copy;
          expect(refused.code, refused.label).not.toBe(0);
        } finally {
          writeFileSync(join(root, 'done'), '');
        }
        const wrote = await back;
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        const resumed = JSON.parse(readFileSync(join(root, 'resumed.json'), 'utf8'));
        expect(JSON.stringify(resumed.meta.warnings)).toContain('had no process on record');
      },
      180_000,
    );

    /** Two helpers that resumed under v2026.12.19: again a conversation each and no process. */
    const recordHelpers = (after = 3_600_000) => {
      for (const helper of ['race-helper', 'race-helper-2'])
        query(
          `INSERT INTO session_terminal_bindings (binding_key, session_id, key_kind, key_source, bound_by_provider, bound_at) SELECT replace(binding_key, 'race-conversation', '${helper}'), session_id, key_kind, key_source, bound_by_provider, '${new Date(Date.now() + after).toISOString()}' FROM session_terminal_bindings WHERE binding_key LIKE '%race-conversation%' RETURNING session_id`,
        );
    };
    const foreign = async (caller: NodeJS.ProcessEnv) => {
      const other = await shell('cleo update T7000 --note foreign', caller);
      expect(other.code, other.label).not.toBe(0);
      return other;
    };
    /** The active lead checkpoint of a session, by the agent `lead`. */
    const saveSeat = async (sessionId: string) => {
      const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
      const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
      await (await getTaskAccessor(root)).setMetaValue('lead_checkpoint', {
        ...{ version: 1, phase: 'active', at: new Date().toISOString(), externalAt: null },
        ...{ sessionId, agent: 'lead', officeEpoch: 5, taskId: null, intent: null },
        ...{ ...none, omitted, warnings: [] },
      });
    };
    /** What a refused caller must leave as it was. */
    const kept = () =>
      [
        'SELECT * FROM session_terminal_bindings ORDER BY rowid',
        'SELECT id, status, claimed_by_session, lease_expires_at, notes_json FROM tasks_tasks ORDER BY id',
        'SELECT id, status, ended_at FROM tasks_sessions ORDER BY id',
        "SELECT value FROM tasks_schema_meta WHERE key = 'lead_checkpoint'",
      ].map(query);
    /** Every way to act in the session, by a caller that must not: each is refused and writes nothing. */
    const refusedEverywhere = async (caller: NodeJS.ProcessEnv, id: string) => {
      const before = kept();
      for (const command of [
        'update T7000 --note foreign',
        'claim T7002',
        'update T7001 --checkpoint-task T7003 --note foreign',
        `session end --session ${id}`,
      ]) {
        const other = await shell(`cleo ${command}`, caller);
        expect(other.code, other.label).not.toBe(0);
      }
      for (const refresh of ['', ' --refresh-lead-checkpoint']) {
        const hook = await shell(
          `echo '{"hook_event_name":"Stop","session_id":"x"}' | cleo hook stop --provider claude-code${refresh}`,
          caller,
        );
        expect(hook.label).not.toContain('"sessionId":"' + id);
      }
      expect(kept()).toEqual(before);
    };
    /** The tasks of `work`, with T7001 as the declared continuation, so that it takes a checkpoint. */
    const prepareWork = async () => {
      await addTask('T7002');
      await addTask('T7003');
      writeFileSync(
        join(root, '.cleo', 'project.json'),
        formatProjectManifest({
          schemaVersion: 1,
          id: PROJECT,
          name: 'Start race',
          resumeAnchors: {
            schemaVersion: 1,
            projectId: PROJECT,
            rootTaskIds: ['T7001', 'T7003'],
            continuation: { kind: 'task', id: 'T7001' },
            source: { kind: 'task', id: 'T7003' },
          },
        }),
      );
    };
    /** Update, claim and checkpoint in one program, which stays until \`go\`. */
    const work = `cleo update T7000 --note first >&2 && cleo claim T7002 >&2 && cleo update T7001 --checkpoint-task T7003 --note next >&2 && touch up; ${until('go')}; cleo update T7000 --note second`;

    it.each([
      ['its session id', true],
      ['only its name', false],
    ])(
      'T16259: beside two recorded helpers, keeps working by %s, and nobody else gets in',
      async (_, byId) => {
        const lead = await startUnder19();
        recordHelpers();
        await prepareWork();
        const inherited = { ...named, CLEO_SESSION_ID: lead };
        const stranger = { ...inherited, CLAUDE_CODE_SESSION_ID: 'race-stranger' };
        const { fix } = (await foreign(stranger)).body.error;
        expect(fix).toContain(`${lead} still holds task claims`);
        expect(fix).toContain(`'cleo session resume ${lead}' in `);
        expect(fix).not.toContain('session start');
        // A helper is on record like the lead, but it did not start the session: writing first gains nothing.
        const helper = { ...inherited, CLAUDE_CODE_SESSION_ID: 'race-helper' };
        await refusedEverywhere(helper, lead);
        await refusedEverywhere(stranger, lead);
        const running = shell(work, byId ? inherited : named);
        try {
          await Promise.race([
            seen('up'),
            running.then((early) => Promise.reject(new Error(early.label))),
          ]);
          await foreign(stranger);
          await foreign(inherited);
          await refusedEverywhere(helper, lead);
        } finally {
          writeFileSync(join(root, 'go'), '');
        }
        const wrote = await running;
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        expect(holder('T7002')).toBe(lead);
        // The lead's program ended: its helper does not become the lead, its own conversation does.
        await foreign(helper);
        const back = await shell('cleo update T7000 --note back', byId ? inherited : named);
        expect(back.code, back.label).toBe(0);
        expect(back.body.meta.sessionId, back.label).toBe(lead);
        expect(String(notes())).not.toContain('foreign');
      },
      180_000,
    );

    it.each([
      ['claude', 'CLAUDE_CODE_SESSION_ID', 'its conversation'],
      ['codex', 'CODEX_THREAD_ID', 'its conversation'],
      ['kimi', 'KIMI_CODE_SESSION_ID', 'its conversation'],
      ['agy', 'ANTIGRAVITY_CONVERSATION_ID', 'its conversation'],
      ['gemini', 'GEMINI_SESSION_ID', 'its conversation'],
      ['cursor-agent', 'CURSOR_CONVERSATION_ID', 'its conversation'],
      ['opencode', 'OPENCODE_SESSION_ID', 'its conversation'],
      ['claude', 'CLAUDE_CODE_SESSION_ID', 'no conversation'],
      ['codex', 'CODEX_THREAD_ID', 'no conversation'],
      ['kimi', 'KIMI_CODE_SESSION_ID', 'no conversation'],
      ['agy', 'ANTIGRAVITY_CONVERSATION_ID', 'no conversation'],
      ['gemini', 'GEMINI_SESSION_ID', 'no conversation'],
      ['cursor-agent', 'CURSOR_CONVERSATION_ID', 'no conversation'],
      ['opencode', 'OPENCODE_SESSION_ID', 'no conversation'],
    ])(
      'T16276: after its program ended, an unseen %s conversation (%s) with the inherited id and name needs a resume, with %s on record',
      async (program, variable, record) => {
        const lead = await startUnder19();
        await prepareWork();
        const wrote = await shell('cleo update T7000 --note lead', {
          ...named,
          CLEO_SESSION_ID: lead,
        });
        expect(wrote.code, wrote.label).toBe(0);
        if (record === 'no conversation')
          query(
            `UPDATE session_terminal_bindings SET binding_key = substr(binding_key, 1, instr(replace(binding_key, '#', '|'), '|') - 1) || '|session:${lead}' WHERE key_kind = 'harness' RETURNING session_id`,
          );
        if (record === 'no conversation')
          query(
            "DELETE FROM session_terminal_bindings WHERE key_kind <> 'harness' RETURNING session_id",
          );
        const left = query('SELECT binding_key AS k FROM session_terminal_bindings').map((row) =>
          String(row['k']),
        );
        expect(left.some((key) => /^harness:claude:\d+@/.test(key))).toBe(true);
        expect(left.some((key) => key.includes(conversation))).toBe(record === 'its conversation');
        const helper = {
          ...named,
          CLAUDE_CODE_SESSION_ID: undefined,
          [variable]: 'race-unseen',
          CLEO_SESSION_ID: lead,
        };
        const before = kept();
        for (const command of ['update T7000 --note foreign', 'claim T7002', 'session end']) {
          const refused = await shell(`cleo ${command}`, helper, program);
          expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
          expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${lead}'`);
        }
        expect(kept()).toEqual(before);
        const taken = await shell(
          `cleo session resume ${lead} >&2 && cleo update T7000 --note taken`,
          helper,
          program,
        );
        expect(taken.code, taken.label).toBe(0);
        expect(taken.body.meta.sessionId, taken.label).toBe(lead);
      },
      180_000,
    );

    it.each([
      ['its conversation holds its mailbox', 'lead', 'race-conversation', process.pid, true],
      ['its conversation holds another mailbox', 'office', 'race-conversation', process.pid, true],
      ['another conversation holds its mailbox', 'lead', 'race-other', process.pid, true],
      ['the holder of its mailbox is dead', 'lead', 'race-conversation', 99_999_999, false],
      ['its mailbox was given up', 'lead', null, process.pid, false],
    ])(
      'T16276: a resume of a quiet session by another harness when %s',
      async (_, name, holds, pid, refuses) => {
        const lead = await startUnder19();
        const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
        query(
          `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
        );
        const mailbox = {
          ...{ name, registered: true, retired: false },
          ...(holds
            ? { state: 'held', holder: { cli: 'claude', session_id: holds, pid } }
            : { state: 'available', claimable: true }),
        };
        writeFileSync(
          join(root, 'bin/agentmbx'),
          `#!/bin/sh\ntest "$1 $2" = 'identity list' || exit 1\necho '${JSON.stringify({ identities: [mailbox] })}'\n`,
          { mode: 0o755 },
        );
        const codex = {
          ...named,
          CLAUDE_CODE_SESSION_ID: undefined,
          CODEX_THREAD_ID: 'race-codex',
          CLEO_AGENTMBX_DISABLE: undefined,
          CLEO_AGENTMBX_BIN: join(root, 'bin/agentmbx'),
          MBX_HOME: join(root, 'mbx'),
        };
        const before = kept();
        const resumed = await shell(
          `cleo session resume ${lead} && cleo update T7000 --note taken >&2`,
          codex,
          'codex',
        );
        if (!refuses) {
          expect(resumed.code, resumed.label).toBe(0);
          expect(notes()).toContain('taken');
          return;
        }
        expect(resumed.body.error?.codeName, resumed.label).toBe('E_SESSION_UNBOUND');
        expect(resumed.body.error.message, resumed.label).toContain(`mailbox '${name}'`);
        expect(resumed.label).not.toContain(String(holds));
        expect(kept()).toEqual(before);
      },
      180_000,
    );

    it('T16276: a resume waits while AgentMBX does not answer, and works once it does or is absent', async () => {
      const lead = await startUnder19();
      const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
      query(
        `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
      );
      const binary = join(root, 'bin/agentmbx');
      const codex = {
        ...named,
        CLAUDE_CODE_SESSION_ID: undefined,
        CODEX_THREAD_ID: 'race-codex',
        CLEO_AGENTMBX_DISABLE: undefined,
        CLEO_AGENTMBX_BIN: binary,
        MBX_HOME: join(root, 'mbx'),
      };
      const before = kept();
      const partial = { identities: [{ name: 'lead', registered: true, state: 'held' }] };
      for (const answer of ['exit 75', 'echo broken', `echo '${JSON.stringify(partial)}'`]) {
        writeFileSync(binary, `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
        const refused = await shell(`cleo session resume ${lead}`, codex, 'codex');
        expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
        expect(refused.body.error.message, refused.label).toContain('AgentMBX did not say');
        expect(refused.body.error.fix, refused.label).toContain('Repeat this command');
        expect(kept()).toEqual(before);
      }
      writeFileSync(binary, '#!/bin/sh\necho \'{"identities":[]}\'\n', { mode: 0o755 });
      const taken = await shell(`cleo session resume ${lead}`, codex, 'codex');
      expect(taken.code, taken.label).toBe(0);
      // The next conversation finds the last program gone, and no AgentMBX at all.
      const absent = {
        ...codex,
        CODEX_THREAD_ID: 'race-codex-2',
        CLEO_AGENTMBX_BIN: `${binary}-none`,
      };
      const again = await shell(`cleo session resume ${lead}`, absent, 'codex');
      expect(again.code, again.label).toBe(0);
    }, 180_000);

    it.each([
      ['the live lead', {}],
      ['the live lead, without a tie to the session', { refused: true, child: false }],
      ['a caller while another conversation is the lead', { refused: true, seat: 'race-other' }],
      ['another agent in the conversation of the lead', { refused: true, agent: 'worker' }],
      ['the lead while the program on record still runs', { refused: true, program: 'live' }],
      [
        'a worker when the lead has ended and the seat is free',
        { refused: true, program: 'ended' },
      ],
      ['the lead while AgentMBX reports an error', { refused: true, answer: 'exit 75' }],
      ['the lead while AgentMBX is slow', { refused: true, answer: 'exec sleep 20' }],
      ['the lead without AgentMBX', { refused: true, answer: null }],
    ] as Array<
      [
        string,
        {
          refused?: boolean;
          child?: boolean;
          seat?: string;
          agent?: string;
          program?: 'live' | 'ended';
          answer?: string | null;
        },
      ]
    >)(
      'T16276: an unnamed session that an earlier conversation started, written to by %s',
      async (
        _,
        { refused, child = true, seat = 'race-second', agent = 'lead', program, answer },
      ) => {
        const lead = await startUnder19({});
        // An older release stored the lead without its name, and its own name as a child later.
        query(
          `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
        );
        if (child) {
          const own = 'ses_20260101000200_cccccc';
          await insert(own, agent, Date.now() - 60_000);
          query(
            `UPDATE tasks_sessions SET parent_session_id = '${lead}' WHERE id = '${own}' RETURNING id`,
          );
        }
        const free = program === 'ended';
        const state = {
          ...{ key: PROJECT, epoch: 5, state: free ? 'expired' : 'live', evidence: null },
          head: {
            ...{ agent: 'lead', host: 'here', kind: 'appointment', authority: 'mode' },
            exp: new Date(Date.now() + (free ? -1 : 1) * 3_600_000).toISOString(),
          },
          liveness: free
            ? null
            : {
                ...{ state: 'active', authoritative: true, scope: 'native' },
                ...{ heartbeat_age_s: 1, stale_after_s: 600, session: { session_id: seat } },
              },
        };
        const binary = join(root, 'bin/agentmbx');
        writeFileSync(
          binary,
          `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 1\n${answer ?? `echo '${JSON.stringify(state)}'`}\n`,
          { mode: 0o755 },
        );
        const caller = {
          CLAUDE_CODE_SESSION_ID: 'race-second',
          ...{ CLEO_AGENT_ID: agent, CLEO_SESSION_ID: lead },
          CLEO_AGENTMBX_DISABLE: undefined,
          CLEO_AGENTMBX_BIN: answer === null ? `${binary}-none` : binary,
          MBX_HOME: join(root, 'mbx'),
        };
        const running =
          program &&
          shell(
            `cleo update T7000 --note first >&2 && touch up; ${program === 'live' ? until('go') : 'true'}`,
            { CLEO_SESSION_ID: lead },
          );
        const audits = () => query('SELECT action, details_json FROM tasks_audit_log ORDER BY id');
        try {
          if (program) await seen('up');
          if (free) await running;
          const before = [...kept(), audits()];
          const wrote = await shell('cleo update T7000 --note mine', caller);
          if (refused) {
            expect(wrote.body.error?.codeName, wrote.label).toBe('E_SESSION_UNBOUND');
            expect([...kept(), audits()]).toEqual(before);
            return;
          }
          expect(wrote.code, wrote.label).toBe(0);
          expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        } finally {
          writeFileSync(join(root, 'go'), '');
          await running;
        }
        expect(holder('T7001')).toBe(lead);
        const rows = audits().filter((row) => row['action'] === 'session_lead_seat_resumed');
        expect(rows.map((row) => JSON.parse(String(row['details_json'])))).toEqual([
          {
            ...{ seat: 'lead@here', epoch: 5, previousConversations: [conversation] },
            conversation: 'env:CLAUDE_CODE_SESSION_ID=race-second',
          },
        ]);
        // Recorded: the same conversation goes on, in a new program and without AgentMBX.
        const again = await shell('cleo update T7000 --note again', {
          ...caller,
          CLEO_AGENTMBX_DISABLE: '1',
        });
        expect(again.code, again.label).toBe(0);
        expect(again.body.meta.sessionId, again.label).toBe(lead);
      },
      180_000,
    );

    it('T16276: a helper with its own child session does not get its crashed lead’s by the inherited id', async () => {
      const lead = await startUnder19();
      const wrote = await shell('cleo update T7000 --note lead', {
        ...named,
        CLEO_SESSION_ID: lead,
      });
      expect(wrote.code, wrote.label).toBe(0);
      const helper = 'ses_20260101000200_cccccc';
      await insert(helper, 'helper', Date.now() - 60_000);
      query(
        `UPDATE tasks_sessions SET parent_session_id = '${lead}' WHERE id = '${helper}' RETURNING id`,
      );
      const own = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-helper' };
      await bindTerminalToSession(helper, root, [own]);
      const before = kept();
      const refused = await shell('cleo update T7000 --note foreign', {
        CLAUDE_CODE_SESSION_ID: 'race-helper',
        CLEO_SESSION_ID: lead,
      });
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(kept()).toEqual(before);
    }, 180_000);

    it('T16276: a harness without a conversation id does not get a named session by its id, a plain script does', async () => {
      const lead = await startUnder19();
      const nobody = { CLAUDE_CODE_SESSION_ID: undefined, CLEO_SESSION_ID: lead };
      const before = kept();
      const refused = await shell('cleo update T7000 --note foreign', nobody);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(kept()).toEqual(before);
      const script = await shell('cleo update T7000 --note script', nobody, 'plainsh');
      expect(script.code, script.label).toBe(0);
      expect(script.body.meta.sessionId, script.label).toBe(lead);
    }, 180_000);

    it('T16276: a helper that is the only conversation on record, bound after the start, is not the holder', async () => {
      const lead = await startUnder19();
      query(
        `UPDATE session_terminal_bindings SET bound_at = strftime('%Y-%m-%dT%H:%M:%fZ', bound_at, '+30 seconds') WHERE session_id = '${lead}' RETURNING session_id`,
      );
      const inherited = { ...named, CLEO_SESSION_ID: lead };
      const before = kept();
      const refused = await shell('cleo update T7000 --note foreign', inherited);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(kept()).toEqual(before);
      const taken = await shell(
        `cleo session resume ${lead} >&2 && cleo update T7000 --note taken`,
        inherited,
      );
      expect(taken.code, taken.label).toBe(0);
      expect(taken.body.meta.sessionId, taken.label).toBe(lead);
    }, 180_000);

    it.each([
      ['with', true],
      ['without', false],
    ])(
      'T16259: a lead that names itself in the conversation of its unnamed session, %s helpers, gets no second session',
      async (_, helpers) => {
        const lead = await startUnder19({});
        if (helpers) recordHelpers();
        query(
          `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
        );
        await saveSeat(lead);
        await addTask('T7002');
        const wrote = await shell(
          'cleo update T7000 --note first >&2 && cleo claim T7002 >&2 && cleo update T7000 --note second',
          named,
        );
        expect(wrote.code, wrote.label).toBe(0);
        expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        expect(holder('T7002')).toBe(lead);
        const again = await shell('cleo update T7000 --note restarted', named);
        expect(again.code, again.label).toBe(0);
        expect(again.body.meta.sessionId, again.label).toBe(lead);
        expect(query('SELECT id FROM tasks_sessions')).toEqual([{ id: lead }]);
        // A helper with its own name still gets its own session.
        const helper = await shell('cleo update T7000 --note helper', { CLEO_AGENT_ID: 'worker' });
        expect(helper.code, helper.label).toBe(0);
        expect(helper.body.meta.sessionId, helper.label).not.toBe(lead);
        expect(holder('T7002')).toBe(lead);
      },
      180_000,
    );

    it.each([
      ['bound again after them', 'UPDATE session_terminal_bindings SET bound_at = $later'],
      ['no longer on record', 'DELETE FROM session_terminal_bindings'],
    ])(
      'T16259: a helper that resumed 30 s after the start is not taken for the lead, whose conversation is %s',
      async (_, change) => {
        const lead = await startUnder19();
        recordHelpers(30_000);
        query(
          `${change.replace('$later', `'${new Date(Date.now() + 7_200_000).toISOString()}'`)} WHERE binding_key LIKE '%race-conversation%' RETURNING session_id`,
        );
        await prepareWork();
        const caller = { ...named, CLEO_SESSION_ID: lead };
        await refusedEverywhere({ ...caller, CLAUDE_CODE_SESSION_ID: 'race-helper' }, lead);
        const { fix } = (await foreign(caller)).body.error;
        expect(fix).toContain(`'cleo session resume ${lead}' in `);
        // Too early, by its name alone, or trying to end it: never told to leave its claims behind.
        for (const [command, env] of [
          [`session resume ${lead}`, caller],
          ['update T7000 --note foreign', named],
          [`session end --session ${lead}`, caller],
        ] as const) {
          const early = await shell(`cleo ${command}`, env);
          expect(early.code, early.label).not.toBe(0);
          expect(early.body.error.fix, early.label).not.toContain('session start');
          if (!command.includes('end'))
            expect(early.body.error.fix).toContain(' seconds, or reopen');
        }
        const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
        query(
          `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
        );
        const back = await shell(
          `cleo session resume ${lead} >&2 && cleo update T7000 --note back`,
          caller,
        );
        expect(back.code, back.label).toBe(0);
        expect(back.body.meta.sessionId, back.label).toBe(lead);
      },
      180_000,
    );

    it.each([
      ['no process and no helper', false, false],
      ['no process and two helpers', false, true],
      ['its process and no helper', true, false],
      ['its process and two helpers', true, true],
    ])(
      'T16259: the exported id of an unnamed session means that session where v2026.12.19 started it, with %s on record',
      async (_, process, helpers) => {
        // The rows of a `cleo session start` by the published v2026.12.19, with no lead checkpoint.
        const [lead, at] = ['ses_20261228211338_7cdbc7', new Date().toISOString()];
        query(
          `INSERT INTO tasks_sessions (id, name, status, scope_json, started_at, last_activity) VALUES ('${lead}', 'session-${lead}', 'active', '{"type":"global"}', '${at}', '${at}') RETURNING id`,
        );
        const rows = [[conversation, 'provider', 'CLAUDE_CODE_SESSION_ID']];
        if (process)
          rows.push([
            `harness:claude:99999999@Mon Dec 28 21:13:35 2026|${conversation}`,
            'harness',
            'process',
          ]);
        for (const [key, kind, source] of rows)
          query(
            `INSERT INTO session_terminal_bindings (binding_key, key_kind, key_source, session_id, bound_by_provider, bound_at) VALUES ('${key}', '${kind}', '${source}', '${lead}', 1, '${at}') RETURNING session_id`,
          );
        if (helpers) recordHelpers();
        await addTask('T7002');
        await addTask('T7003');
        for (const [name, task] of [
          ['lead', 'T7002'],
          ['any-other', 'T7003'],
        ]) {
          const caller = { CLEO_AGENT_ID: name, CLEO_SESSION_ID: lead };
          const wrote = await shell(
            `cleo update T7000 --note first >&2 && cleo claim ${task} >&2 && cleo update T7000 --note second`,
            caller,
          );
          expect(wrote.code, wrote.label).toBe(0);
          expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
        }
        expect([holder('T7002'), holder('T7003')]).toEqual([lead, lead]);
        expect(query('SELECT id FROM tasks_sessions')).toEqual([{ id: lead }]);
      },
      180_000,
    );

    it('T16259: a lead whose session has no name writes under its own, and a caller that inherited both does not', async () => {
      const lead = await startUnder19({});
      recordHelpers();
      query(
        `UPDATE tasks_sessions SET agent_handle = NULL, agent_identifier = NULL WHERE id = '${lead}' RETURNING id`,
      );
      await saveSeat(lead);
      await prepareWork();
      const caller = { ...named, CLEO_SESSION_ID: lead };
      for (const other of ['race-stranger', 'race-helper'])
        await refusedEverywhere({ ...caller, CLAUDE_CODE_SESSION_ID: other }, lead);
      const rows = () => query('SELECT * FROM session_terminal_bindings ORDER BY rowid');
      const before = rows();
      writeFileSync(join(root, 'go'), '');
      const wrote = await shell(work, caller);
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(lead);
      expect(existsSync(join(root, 'up')), wrote.label).toBe(true);
      expect([holder('T7001'), holder('T7002')]).toEqual([lead, lead]);
      // Its own process may be added; nobody's row is taken away.
      expect(rows()).toEqual(expect.arrayContaining(before));
      // Another agent's name is not the lead's, and that agent is told to take its own session.
      const worker = { ...caller, CLEO_AGENT_ID: 'worker', CLAUDE_CODE_SESSION_ID: 'race-helper' };
      expect((await foreign(worker)).body.error.fix).toContain('session start --agent worker');

      // Without its conversation on record nothing proves the lead: the printed way works.
      query(
        "DELETE FROM session_terminal_bindings WHERE binding_key LIKE '%race-conversation%' RETURNING session_id",
      );
      const { fix } = (await foreign(caller)).body.error;
      expect(fix).toContain(`'cleo session resume ${lead}' in `);
      expect(fix).toContain('continue in the conversation that started it');
      expect(fix).not.toContain('env -u');
      expect(fix).not.toContain('session start');
      const quiet = new Date(Date.now() - 6 * 60_000).toISOString();
      query(
        `UPDATE tasks_sessions SET started_at = '${quiet}', last_activity = '${quiet}' WHERE id = '${lead}' RETURNING id`,
      );
      const way = await shell(
        `cleo session resume ${lead} >&2 && cleo update T7000 --note way`,
        caller,
      );
      expect(way.code, way.label).toBe(0);
      expect(way.body.meta.sessionId, way.label).toBe(lead);
      expect(String(notes())).not.toContain('foreign');
    }, 180_000);
  });

  it('keeps a crashed lead’s session from a second live process of the returned lead’s conversation', async () => {
    const { lead, there } = await crashInWorktree();
    const copy = `'${join(root, 'claude')}' -c "cleo session resume ${lead} >'${root}/copy.json'; cleo update T7000 --note copy >&2; true"`;
    // The first process has a session of its own; the copy shares its conversation and name only.
    const first = await shell(
      `${there} && cleo update T7000 --note first >'${root}/first.json' && ${copy} && cleo update T7000 --note own`,
      { CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: 'race-new' },
    );
    expect(first.code, first.label).toBe(0);
    const own = JSON.parse(readFileSync(join(root, 'first.json'), 'utf8')).meta.sessionId;
    expect(first.body.meta.sessionId, first.label).toBe(own);
    expect(own).not.toBe(lead);
    const answer = JSON.parse(readFileSync(join(root, 'copy.json'), 'utf8'));
    expect(answer.success, JSON.stringify(answer)).toBe(false);
    // The first process is on record, so the refusal names it.
    expect(answer.error.message).toMatch(new RegExp(`${own} \\(pid \\d+\\) holds agent:lead`));
    expect(answer.error.fix).not.toContain(`session end --session ${lead}`);
    expect(String(notes())).not.toContain('copy');
    expect(holder('T7001')).toBe(lead);
  }, 180_000);

  it.each([
    ['node bin/cleo.js', `exec '${process.execPath}' '${PACKAGE}/bin/cleo.js' "$@"`],
    ['the installed sh launcher', `CLEO_PKG_DIR='${PACKAGE}'\n. "$CLEO_PKG_DIR/bin/launcher.sh"`],
  ])(
    'T16024: through %s, a lead writes while ps fails and its copy is refused',
    async (_how, start) => {
      writeFileSync(join(root, 'bin/cleo'), `#!/bin/sh\n${start}\n`);
      writeFileSync(join(root, 'failing-ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      // What the store holds, read beside the CLI just before and just after the refused copy.
      writeFileSync(
        join(root, 'dump.mjs'),
        `import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('.cleo/cleo.db', { readOnly: true });
const tables = ['tasks_tasks', 'tasks_sessions', 'session_terminal_bindings', 'tasks_audit_log'];
console.log(JSON.stringify(tables.map((name) => db.prepare('SELECT * FROM ' + name).all())));`,
      );
      const dump = `'${process.execPath}' dump.mjs`;
      const copy = `${dump} >before.json && '${root}/claude' -c "cleo update T7000 --note copy >copy.json; echo \\$? >copy.code" && ${dump} >after.json`;
      const own = await shell(
        `cleo session start --agent lead --field /data/id >own.id && mv failing-ps bin/ps && ${copy} && cleo update T7000 --note own`,
        { CLEO_AGENT_ID: 'lead' },
      );
      expect(own.code, own.label).toBe(0);
      expect(own.body.meta.sessionId).toBe(readFileSync(join(root, 'own.id'), 'utf8').trim());
      const refused = JSON.parse(readFileSync(join(root, 'copy.json'), 'utf8'));
      expect(refused.error?.codeName, JSON.stringify(refused)).toBe('E_SESSION_AMBIGUOUS');
      expect(refused.error.message).toContain('ps could not read your own process');
      expect(readFileSync(join(root, 'copy.code'), 'utf8').trim()).toBe('27');
      const [before, after] = ['before.json', 'after.json'].map((name) =>
        JSON.parse(readFileSync(join(root, name), 'utf8')),
      );
      expect(before[0]).toHaveLength(2);
      expect(after).toEqual(before);
      expect(String(notes())).toContain('own');
      expect(String(notes())).not.toContain('copy');
    },
    120_000,
  );

  it('never lets a named worker act by the inherited id of an unnamed lead', async () => {
    const lead = (await cli('session', 'start')).body.data.id;
    const claimed = await cli('claim', 'T7001');
    expect(claimed.code, claimed.label).toBe(0);
    const wrote = await shell("cleo update T7000 --note 'as lead'", {
      CLEO_AGENT_ID: 'worker',
      CLEO_SESSION_ID: lead,
    });
    if (wrote.code === 0) expect(wrote.body.meta.sessionId, wrote.label).not.toBe(lead);
    expect(holder('T7001')).toBe(lead);
  }, 120_000);

  it('works after its exported session ended, with the start it prints', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const first = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    const env = { CLEO_SESSION_ID: first };
    const ended = await shell('cleo session end', env);
    expect(ended.code, ended.label).toBe(0);
    const refused = await shell("cleo update T7000 --note 'after end'", env);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    const [command = ''] = printed(refused.body.error.fix);
    const pasted = await shell(`${command} >&2 && cleo update T7000 --note pasted`, env);
    expect(pasted.code, pasted.label).toBe(0);
    expect(pasted.body.meta.sessionId, pasted.label).not.toBe(first);
    // A plain start is enough too: the ended id no longer hides the new binding.
    await shell(`cleo session end --session ${pasted.body.meta.sessionId}`, {
      CLEO_AGENT_ID: command.match(/CLEO_AGENT_ID=(\S+)/)?.[1],
    });
    const again = await shell('cleo session start --agent again', env);
    expect(again.code, again.label).toBe(0);
    const wrote = await shell('cleo update T7000 --note again', env);
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(again.body.data.id);
  }, 180_000);

  it('suggests one name per conversation, or the caller’s own, and finds that session after a restart', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const suggested = async (thread: string, agent?: string) => {
      const env = {
        CLAUDE_CODE_SESSION_ID: undefined,
        CODEX_THREAD_ID: thread,
        CLEO_AGENT_ID: agent,
      };
      const status = await shell('cleo session status', env, 'codex');
      expect(status.code, status.label).toBe(0);
      return /--agent ([^' ]+)'/.exec(status.body.data.session.fix)?.[1];
    };
    // Codex ids of consecutive conversations share their first characters.
    const first = await suggested('01a2b6d9-234b-7000');
    expect(first).toMatch(/^agent-[0-9a-f]{6}$/);
    expect(await suggested('01a2b6d9-234b-7000')).toBe(first);
    expect(await suggested('01a2b6d9-3783-7000')).not.toBe(first);
    expect(await suggested('01a2b6d9-234b-7000', 'me')).toBe('me');
    expect(await suggested('01a2b6d9-234b-7000', 'lead')).toBe(first);

    // The earlier session of a caller named 'me' has ended, and its id is still exported.
    const ended = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    await cli('session', 'end', '--session', ended);
    const env = { CLEO_AGENT_ID: 'me', CLEO_SESSION_ID: ended };
    const refused = await shell('cleo claim T7001', env);
    expect(refused.body.error?.fix, refused.label).toContain('--agent me');
    const [command = ''] = printed(refused.body.error.fix);
    const started = await shell(`${command} >&2 && cleo claim T7001`, env);
    expect(started.code, started.label).toBe(0);
    const restarted = await shell('cleo update T7001 --note restarted', env);
    expect(restarted.code, restarted.label).toBe(0);
    expect(restarted.body.meta.sessionId, restarted.label).toBe(holder('T7001'));
  }, 180_000);

  it('names AgentMBX when it ties the conversation to another live session, with a way on', async () => {
    const mine = (await cli('session', 'start', '--agent', 'me')).body.data.id;
    await insert(LEAD, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(LEAD, root, [
      { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-earlier' },
    ]);
    let reported = LEAD;
    const daemon = createServer({ allowHalfOpen: true }, (socket) =>
      socket.once('data', (chunk) => {
        const { id, verb } = JSON.parse(
          Buffer.from(String(chunk).trim().split(' ')[1] ?? '', 'base64').toString('utf8'),
        );
        const reply =
          verb === 'session.join'
            ? { ok: true, data: { cleo_session_id: reported } }
            : {
                ok: true,
                data: { agentmbx: 'stub', rpc: [1], rpc_revision: 5, verbs: ['session.join'] },
              };
        socket.end(`${Buffer.from(JSON.stringify({ v: 1, id, ...reply })).toString('base64')}\n`);
      }),
    );
    mkdirSync(join(root, 'mbx'));
    writeFileSync(join(root, 'bin/agentmbx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await new Promise<void>((done) => daemon.listen(join(root, 'mbx/mcp.sock'), done));
    const env = { CLEO_AGENTMBX_DISABLE: undefined, MBX_HOME: join(root, 'mbx') };
    const save = 'cleo update T7000 --note joined';
    try {
      const refused = await shell(save, env);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message, refused.label).toContain(`AgentMBX`);
      expect(refused.body.error.message, refused.label).toContain(LEAD);
      const way = refused.body.error.fix.match(/'(export [^']+)'/)?.[1];
      const wrote = await shell(`${way} && ${save}`, env);
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(mine);
      // A stale record is no evidence: the session it names has ended.
      const accessor = await getTaskAccessor(root);
      reported = 'ses_20260101000200_cccccc';
      await insert(reported, 'old', Date.now() - 120_000);
      const [old] = (await accessor.loadSessions({})).filter((s) => s.id === reported);
      await accessor.upsertSingleSession({ ...old!, status: 'ended', endedAt: old!.startedAt });
      const after = await shell(save, env);
      expect(after.code, after.label).toBe(0);
    } finally {
      await new Promise((done) => daemon.close(done));
    }
  }, 180_000);

  it('names the crashed session of the same agent in a new conversation’s first refusal', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const key = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    await bindTerminalToSession(LEAD, root, [
      { ...provider, key },
      { ...deadHarness, key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${key}` },
    ]);
    await claim('T7001', LEAD);
    for (const caller of [{ CLEO_AGENT_ID: 'lead' }, {}]) {
      const refused = await shell('cleo update T7000 --note silent', caller);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.message, refused.label).toMatch(
        /agent 'lead', holds T7001.*last active 20/,
      );
      expect(printed(refused.body.error.fix)[0], refused.label).toBe(`cleo session resume ${LEAD}`);
    }
    await leadSwitchesBack(`cleo session resume ${LEAD}`, LEAD, (text) =>
      shell(text, { CLEO_AGENT_ID: 'lead' }),
    );
    expect(holder('T7001')).toBe(LEAD);
  }, 180_000);

  it('keeps an ordinary user working after /clear gave the same process a new conversation', async () => {
    const cleared = 'export CLAUDE_CODE_SESSION_ID=race-cleared';
    const save = 'cleo update T7000 --note';
    const lead =
      'cleo session start --field /data/id --agent lead >lead.id && cleo claim T7001 >&2';
    const wrote = await shell(`${lead} && ${cleared} && ${save} cleared`);
    expect(wrote.code, wrote.label).toBe(0);
    const own = holder('T7001');
    expect(wrote.body.meta.sessionId, wrote.label).not.toBe(own);
    const back = `cleo session resume ${own}`;
    expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain(`run '${back}' to act as`);
  }, 180_000);

  it.each([
    ['from the start', 'export CLEO_AGENT_ID=lead &&', false],
    ['only after /clear', '', false],
    ['from the start, beside another agent', 'export CLEO_AGENT_ID=lead &&', true],
  ])(
    'keeps a lead that exported its name in its session after /clear, named %s',
    async (_when, named, peer) => {
      if (peer) await insert('ses_20260101000300_dddddd', 'peer', Date.now());
      const lead = `${named} cleo session start --agent lead >&2 && cleo claim T7001 >&2`;
      const cleared = 'export CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-cleared';
      const reads = ['briefing', 'session status', 'current'].map((read) => `cleo ${read} >&2`);
      const save = 'cleo update T7000 --note cleared';
      const again = 'export CLAUDE_CODE_SESSION_ID=race-cleared-again';
      const wrote = await shell(
        [
          lead,
          cleared,
          ...reads,
          `${save} >first.json`,
          'cat first.json >&2',
          again,
          ...reads,
          save,
        ].join(' && '),
      );
      expect(wrote.code, wrote.label).toBe(0);
      const own = holder('T7001');
      expect(own).toBeTruthy();
      expect(wrote.body.meta.sessionId, wrote.label).toBe(own);
    },
    180_000,
  );

  it.each([
    ['before', 'CLEO_AGENT_ID=lead'],
    ['after', 'CLEO_AGENT_ID=lead'],
    ['before', 'unnamed=1'],
  ])(
    'keeps the lead in its session when a refused copy tried %s its /clear and still runs, started with %s',
    async (when, named) => {
      // The copy tries in the old conversation, then after a /clear of its own.
      const tries =
        'cleo update T7000 --note copy >copy1.json; export CLAUDE_CODE_SESSION_ID=race-copy; cleo update T7000 --note copy >copy2.json; touch tried; exec sleep 60';
      const copy = `CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-conversation ./claude -c '${tries}' >&2 & while [ ! -e tried ]; do sleep 0.1; done`;
      const clear = 'export CLEO_AGENT_ID=lead CLAUDE_CODE_SESSION_ID=race-cleared';
      const wrote = await shell(
        [
          `trap 'kill %1' EXIT; export ${named}`,
          'cleo session start --agent lead >&2; cleo claim T7001 >&2',
          ...(when === 'before' ? [copy, clear] : [clear, copy]),
          'cleo update T7001 --note cleared',
        ].join('\n'),
      );
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
      for (const name of ['copy1.json', 'copy2.json'])
        expect(JSON.parse(readFileSync(join(root, name), 'utf8')).success, name).toBe(false);
      expect(query('SELECT id FROM tasks_sessions'), wrote.label).toHaveLength(1);
      expect(String(notes())).not.toContain('copy');
    },
    180_000,
  );

  it('lets a second process write in an unnamed session, without recording it beside the live one', async () => {
    const wrote = await shell(
      [
        'cleo session start >&2; cleo claim T7001 >&2',
        './claude -c "cleo update T7000 --note second >second.json; true"',
        'cleo update T7001 --note first',
      ].join('\n'),
    );
    expect(wrote.code, wrote.label).toBe(0);
    const second = JSON.parse(readFileSync(join(root, 'second.json'), 'utf8'));
    expect(second.meta.sessionId, JSON.stringify(second)).toBe(holder('T7001'));
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    const rows = query(
      "SELECT DISTINCT substr(binding_key, 1, instr(binding_key, '|') - 1) AS process FROM session_terminal_bindings WHERE key_kind = 'harness'",
    );
    expect(rows).toHaveLength(1);
  }, 180_000);

  /** The row an older release left on the lead's session for a live copy it had refused. */
  const leaveRow = (pid: number) =>
    getNativeTasksDb(root)
      ?.prepare(
        "INSERT INTO session_terminal_bindings (binding_key, session_id, bound_by_provider, key_kind, key_source) SELECT ? || substr(binding_key, instr(binding_key, '|')), session_id, 1, key_kind, key_source FROM session_terminal_bindings WHERE key_kind = 'harness' LIMIT 1",
      )
      .run(`harness:claude:${pid}@${readProcessEntry(pid)?.startedAt}`);

  it.each([
    ['lead', 'name'],
    ['copy', 'name'],
    ['lead', 'session id'],
    ['copy', 'session id'],
  ] as const)(
    'gives a dead lead’s session to the %s when it acts first by its %s, never to both',
    async (winner, by) => {
      const named = { CLEO_AGENT_ID: 'lead' };
      const lead = await shell('cleo session start --agent lead >&2; cleo claim T7001', named);
      expect(lead.code, lead.label).toBe(0);
      const env = by === 'name' ? named : { CLEO_SESSION_ID: String(holder('T7001')) };
      const other = winner === 'lead' ? 'copy' : 'lead';
      const wait = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
      const act = (name: string) =>
        `cleo update T7000 --note ${name} >${name}.json; echo $? >${name}.code`;
      const run = (name: string) =>
        shell(
          `echo $$ >${name}.pid; ${wait(`${name}.go`)}; ${act(name)}; touch ${name}.done; ${wait(`${name}.stop`)}`,
          env,
        );
      const at = (name: string) => join(root, name);
      const seen = (name: string) =>
        vi.waitFor(() => expect(existsSync(at(name))).toBe(true), 60_000);
      const both = [run('lead'), run('copy')];
      try {
        await seen('copy.pid');
        await vi.waitFor(() => expect(readFileSync(at('copy.pid'), 'utf8')).toMatch(/\d\n/), 5_000);
        leaveRow(Number(readFileSync(at('copy.pid'), 'utf8')));
        for (const name of [winner, other]) {
          writeFileSync(at(`${name}.go`), '');
          await seen(`${name}.done`);
        }
        const said = (name: string) => readFileSync(at(`${name}.json`), 'utf8');
        expect(readFileSync(at(`${winner}.code`), 'utf8').trim(), said(winner)).toBe('0');
        expect(readFileSync(at(`${other}.code`), 'utf8').trim(), said(other)).toBe('27');
        const { fix } = JSON.parse(said(other)).error;
        expect(fix).toContain(`pid ${readFileSync(at(`${winner}.pid`), 'utf8').trim()}`);
        expect(fix).toContain('close it, then repeat this command');
      } finally {
        for (const name of ['lead', 'copy'])
          for (const step of ['go', 'stop']) writeFileSync(at(`${name}.${step}`), '');
        await Promise.all(both);
      }
      const back = await shell('cleo update T7001 --note back', env);
      expect(back.code, back.label).toBe(0);
      expect(back.body.meta.sessionId, back.label).toBe(holder('T7001'));
    },
    180_000,
  );

  it.each(
    (['at the same time', 'one after the other'] as const).flatMap((when) =>
      [true, false].flatMap((old) => [undefined, 'lead'].map((name) => [when, old, name] as const)),
    ),
  )(
    'lets one of two write by the exported id %s once the lead died, with a row of an older release: %s, named %s',
    async (when, old, name) => {
      const env = { CLEO_AGENT_ID: 'lead' };
      const lead = await shell(
        'cleo session start --agent lead --field /data/id >lead.id; cleo claim T7001',
        env,
      );
      expect(lead.code, lead.label).toBe(0);
      const row = spawn('sleep', ['120']);
      try {
        if (old) leaveRow(row.pid ?? 0);
        const wait = (file: string) => `while [ ! -e ${file} ]; do sleep 0.05; done`;
        const act = (self: string, other: string, first: string) =>
          shell(
            `read CLEO_SESSION_ID <lead.id; export CLEO_SESSION_ID; touch ${self}.up; ${wait(first)}; cleo update T7000 --note ${self}; code=$?; touch ${self}.done; ${wait(`${other}.done`)}; exit $code`,
            { CLEO_AGENT_ID: name },
          );
        const both = await Promise.all([
          act('one', 'two', 'two.up'),
          act('two', 'one', when === 'at the same time' ? 'one.up' : 'one.done'),
        ]);
        const label = both.map((one) => one.label).join('\n');
        const codes = both.map((one) => one.code);
        expect(when === 'at the same time' ? codes.sort() : codes, label).toEqual([0, 27]);
        expect(
          both.map((_, i) => String(notes()).includes([': one', ': two'][i] ?? '')).sort(),
          label,
        ).toEqual([false, true]);
      } finally {
        row.kill();
      }
    },
    180_000,
  );

  it.each([
    'a dead process',
    'only its old conversation',
    'nothing',
  ])('lets a live lead write and review in its second session by id, which has %s on record', async (left) => {
    const reviewer = 'ses_20260101000400_eeeeee';
    const author = 'ses_20260101000500_ffffff';
    await insert(reviewer, 'reviewer', Date.now() - 60_000);
    const old = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-old' };
    const died = { ...deadHarness, key: deadHarness.key.replace(conversation, old.key) };
    const count = left === 'nothing' ? 0 : left === 'a dead process' ? 2 : 1;
    const recorded = (rows: (typeof old | typeof died)[]) => rows.slice(0, count);
    await bindTerminalToSession(reviewer, root, recorded([old, died]));
    // A second one, in which the detached script acts first, with nothing but the id exported.
    const checker = 'ses_20260101000410_eeeee1';
    await insert(checker, 'checker', Date.now() - 60_000);
    const older = { ...old, key: 'env:CLAUDE_CODE_SESSION_ID=race-older' };
    const gone = {
      ...died,
      key: died.key.replace('900001', '900002').replace('race-old', 'race-older'),
    };
    await bindTerminalToSession(checker, root, recorded([older, gone]));
    await insert(author, 'author', Date.now() - 60_000);
    const accessor = await getTaskAccessor(root);
    const task = await accessor.loadSingleTask('T7001');
    const acceptance = ['One', 'Two', 'Three', 'Four'];
    await accessor.upsertSingleTask({ ...task, acceptance } as Task);
    await accessor.transaction((tx) => tx.insertAcRows(buildFreshAcRows('T7001', acceptance)));
    await claim('T7001', author);
    writeFileSync(
      join(root, '.cleo', 'config.json'),
      JSON.stringify({ lifecycle: { mode: 'strict' } }),
    );
    writeFileSync(
      join(root, 'detached.sh'),
      [
        '. ./say.sh; ps -o ppid= -p $$ >script.ppid',
        'export CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer',
        'say script-own cleo update T7000 --note script-own',
        'say script-verdict cleo review verdict local --task T7001 --ac AC2 --met --reason "It does" --packet "$(cat packet)"',
        'say script-lead env CLEO_AGENT_ID=lead cleo update T7000 --note script-lead',
        'say script-bare env -u CLEO_AGENT_ID cleo update T7000 --note script-bare',
        "L=$(tr -d '\"\\n' <lead.id)",
        'say script-of-lead env CLEO_SESSION_ID=$L CLEO_AGENT_ID=lead cleo update T7000 --note script-of-lead',
        'say script-of-id env -u CLEO_AGENT_ID CLEO_SESSION_ID=$L cleo update T7000 --note script-of-id',
        'say script-only env -u CLEO_AGENT_ID CLEO_SESSION_ID=$C cleo review verdict local --task T7001 --ac AC3 --met --reason "It does" --packet "$(cat packet)"',
        'say script-as-lead env CLEO_AGENT_ID=lead cleo review verdict local --task T7001 --ac AC4 --met --reason "It does" --packet "$(cat packet)"',
        'say script-unset env -u CLEO_AGENT_ID cleo review verdict local --task T7001 --ac AC4 --met --reason "It does" --packet "$(cat packet)"',
        'touch script.done',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'say.sh'),
      'say() { n=$1; shift; "$@" >$n.json 2>$n.err; echo $? >$n.code; }\n',
    );
    const at = (name: string) => join(root, name);
    const ran = (name: string) => {
      const label = ['code', 'json', 'err'].map((end) =>
        readFileSync(at(`${name}.${end}`), 'utf8'),
      );
      return { code: Number(label[0]), label: `${name}: ${label.join('\n')}` };
    };
    const lead = shell(
      [
        '. ./say.sh; git config user.email a@b.c; git config user.name author',
        'git checkout -q -b main; git commit -q --allow-empty -m init; git checkout -q -b task/T7001',
        'echo done >work.txt; git add work.txt; git commit -q -m "feat: T7001 work"',
        `export R=${reviewer} C=${checker} CLEO_AGENT_ID=lead`,
        'say start cleo session start --agent lead --field /data/id; cat start.json >lead.id',
        'say evidence cleo verify T7001 --gate implemented --evidence "commit:$(git rev-parse HEAD);files:work.txt;satisfies:T7001#AC1;satisfies:T7001#AC2;satisfies:T7001#AC3;satisfies:T7001#AC4"',
        'say own env CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer cleo update T7000 --note own',
        'say lead1 cleo update T7000 --note lead1',
        'say leadname env CLEO_SESSION_ID=$R cleo update T7000 --note leadname',
        'say lead2 cleo update T7000 --note lead2',
        'say bare env -u CLEO_AGENT_ID CLEO_SESSION_ID=$R cleo update T7000 --note bare',
        "say packet cleo review packet local --task T7001 --field /data/packetSha256; tr -d '\"\\n' <packet.json >packet",
        'say verdict env CLEO_SESSION_ID=$R CLEO_AGENT_ID=reviewer cleo review verdict local --task T7001 --ac AC1 --met --reason "It does" --packet "$(cat packet)"',
        '(nohup /bin/sh detached.sh >/dev/null 2>&1 &)',
        'while [ ! -e script.done ]; do sleep 0.1; done; touch ready; while [ ! -e stop ]; do sleep 0.1; done',
        'cleo update T7000 --note last',
      ].join('\n'),
    );
    try {
      await vi.waitFor(() => expect(existsSync(at('ready'))).toBe(true), 120_000);
      for (const name of ['start', 'evidence', 'packet'])
        expect(ran(name).code, ran(name).label).toBe(0);
      const id = readFileSync(at('lead.id'), 'utf8').trim();
      const wrote = { own: reviewer, lead1: id, leadname: reviewer, lead2: id, bare: reviewer };
      const script = { 'script-own': reviewer, 'script-lead': reviewer, 'script-bare': reviewer };
      // The lead's own script writes beside its live program, by name and id or by the id alone.
      const ofLead = { 'script-of-lead': id, 'script-of-id': id };
      for (const [name, by] of Object.entries({ ...wrote, ...script, ...ofLead })) {
        expect(ran(name).code, ran(name).label).toBe(0);
        const said = JSON.parse(readFileSync(at(`${name}.json`), 'utf8'));
        expect(said.meta.sessionId, ran(name).label).toBe(by);
      }
      // The session's own agent stands in the record.
      const verdicts = {
        verdict: 'reviewer',
        'script-verdict': 'reviewer',
        'script-unset': 'reviewer',
      };
      for (const [name, by] of Object.entries({ ...verdicts, 'script-only': 'checker' })) {
        expect(ran(name).code, ran(name).label).toBe(0);
        expect(ran(name).label).toContain(`"${by}"`);
      }
      // T14852: never under another agent's exported name; the fix is the call above.
      expect(ran('script-as-lead').code, ran('script-as-lead').label).toBe(6);
      expect(ran('script-as-lead').label).toContain('Unset CLEO_AGENT_ID');
      expect(readFileSync(at('script.ppid'), 'utf8').trim()).toBe('1');
      expect((await sessionsHeldByBindings([reviewer], root)).get(reviewer)).toBe('live-harness');
      // The reviewer session now runs in the lead's program: nobody else gets it by its id, and a
      // worker that inherited the lead's id does not get the lead's.
      for (const [env, agent] of [
        [reviewer, undefined],
        [reviewer, 'reviewer'],
        [id, 'worker'],
      ]) {
        const other = await shell('cleo update T7000 --note stranger', {
          CLAUDE_CODE_SESSION_ID: 'race-second',
          CLEO_SESSION_ID: env,
          CLEO_AGENT_ID: agent,
        });
        expect([24, 27], other.label).toContain(other.code);
      }
      expect(notes()).not.toContain('stranger');
    } finally {
      writeFileSync(at('stop'), '');
    }
    const last = await lead;
    expect(last.code, last.label).toBe(0);
    expect(last.body.meta.sessionId, last.label).toBe(readFileSync(at('lead.id'), 'utf8').trim());
  }, 240_000);

  it.each([
    'with',
    'without',
  ])('lets a lead %s the lead’s seat go on in its second session that still has an old claim', async (seat) => {
    const reviewer = 'ses_20260101000400_eeeeee';
    await insert(reviewer, 'reviewer', Date.now() - 60_000);
    const old = { ...provider, key: 'env:CLAUDE_CODE_SESSION_ID=race-old' };
    const died = { ...deadHarness, key: deadHarness.key.replace(conversation, old.key) };
    await bindTerminalToSession(reviewer, root, [old, died]);
    await claim('T7001', reviewer);
    // One with a claim and no process on record: nobody can tell whether it still runs.
    const checker = 'ses_20260101000410_eeeee1';
    await insert(checker, 'checker', Date.now() - 60_000);
    await bindTerminalToSession(checker, root, [
      { ...old, key: 'env:CLAUDE_CODE_SESSION_ID=race-older' },
    ]);
    await addTask('T7002');
    await claim('T7002', checker);
    const lead = 'ses_20260101000000_aaaaaa';
    await insert(lead, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(lead, root, [provider, deadHarness]);
    const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
    const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
    if (seat === 'with')
      await (await getTaskAccessor(root)).setMetaValue('lead_checkpoint', {
        ...{ version: 1, phase: 'active', at: new Date().toISOString(), externalAt: null },
        ...{ sessionId: lead, agent: 'lead', officeEpoch: null, taskId: null, intent: null },
        ...{ ...none, omitted, warnings: [] },
      });
    const wrote = await shell(
      `cleo update T7000 --note mine >&2; CLEO_SESSION_ID=${reviewer} cleo update T7001 --note second`,
      { CLEO_AGENT_ID: 'lead' },
    );
    if (seat === 'without') {
      expect(wrote.code, wrote.label).toBe(24);
      expect(wrote.body.error.fix).toContain("put 'env -u CLEO_AGENT_ID' before this command");
      const again = await shell(
        `CLEO_SESSION_ID=${reviewer} env -u CLEO_AGENT_ID cleo update T7001 --note second`,
        { CLEO_AGENT_ID: 'lead' },
      );
      expect(again.code, again.label).toBe(0);
      expect(again.body.meta.sessionId, again.label).toBe(reviewer);
    } else {
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(reviewer);
    }
    const unchecked = await shell('cleo update T7000 --note unchecked', {
      CLEO_AGENT_ID: 'checker',
      CLEO_SESSION_ID: checker,
    });
    expect(unchecked.code, unchecked.label).toBe(seat === 'without' ? 24 : 0);
    expect(holder('T7002')).toBe(checker);
    expect(holder('T7001')).toBe(reviewer);
  }, 120_000);

  it('keeps a crashed lead’s session from a worker with another name that inherited its id', async () => {
    const lead = await shell(
      'cleo session start --agent lead --field /data/id >lead.id; cleo claim T7001',
      { CLEO_AGENT_ID: 'lead' },
    );
    expect(lead.code, lead.label).toBe(0);
    const id = String(holder('T7001'));
    const inherited = { CLEO_SESSION_ID: id, CLEO_AGENT_ID: 'worker' };
    for (const conversationId of ['race-conversation', 'race-second']) {
      const env = { ...inherited, CLAUDE_CODE_SESSION_ID: conversationId };
      const refused = await shell('cleo update T7000 --note worker', env);
      expect(refused.code, refused.label).toBe(24);
      const command = printed(refused.body.error.fix).at(-1);
      const own = await shell(
        `${command} >&2; cleo update T7000 --note own; code=$?; unset CLEO_AGENT_ID; export CLEO_SESSION_ID=${id} CLEO_AGENT_ID=worker; cleo update T7000 --note worker >&2 && code=99; exit $code`,
        env,
      );
      expect(own.code, own.label).toBe(0);
      expect(own.body.meta.sessionId, own.label).not.toBe(id);
    }
    const back = await shell('cleo update T7001 --note back', {
      CLEO_SESSION_ID: id,
      CLEO_AGENT_ID: 'lead',
    });
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(id);
    expect(holder('T7001')).toBe(id);
  }, 180_000);

  /** Shell text as cron or launchd runs it: a bare environment, below init, outside any harness. */
  async function unattended(text: string) {
    writeFileSync(join(root, 'job.sh'), `{ ${text}; } >job.out 2>&1; echo $? >job.code\n`);
    rmSync(join(root, 'job.code'), { force: true });
    const home = join(root, 'home');
    const env = { PATH: `${root}/bin:${process.env['PATH']}`, HOME: home, CLEO_HOME: home };
    const off = { CLEO_DAEMON_DISABLE: '1', CLEO_DISABLE_AUTO_SYNC: '1', CLEO_WARM: '0' };
    spawnSync('/bin/sh', ['-c', '(nohup /bin/sh job.sh >/dev/null 2>&1 &)'], {
      cwd: root,
      env: { ...env, ...off },
    });
    const code = () => {
      const file = join(root, 'job.code');
      return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    };
    await vi.waitFor(() => expect(code()).not.toBe(''), { timeout: 60_000, interval: 100 });
    return { code: Number(code()), out: readFileSync(join(root, 'job.out'), 'utf8') };
  }

  it('lets a job that no agent runs write beside a live lead, and end no session that runs', async () => {
    const lead = shell(
      'cleo session start --agent lead --field /data/id >lead.id && cleo claim T7001 >&2 && touch up; while [ ! -e stop ]; do sleep 0.1; done; cleo update T7000 --note still',
      { CLEO_AGENT_ID: 'lead' },
    );
    try {
      await vi.waitFor(() => expect(existsSync(join(root, 'up'))).toBe(true), 60_000);
      const id = String(holder('T7001'));
      for (const act of ['cleo done T7000', 'cleo complete T7000']) {
        const judged = await unattended(act);
        expect(judged.out, act).not.toContain('E_SESSION');
        expect(judged.out, act).toMatch(/E_|"success":true/);
      }
      for (const job of [
        'cleo update T7000 --note cron',
        // A person's terminal tab names no agent either.
        'TERM_SESSION_ID=tab cleo update T7000 --note tab',
        // A host without `ps`.
        `PATH=${root}/bin cleo update T7000 --note bare-host`,
        "cleo add 'Found by a job' --type saga --acceptance a --acceptance b --acceptance c --acceptance d --acceptance e",
        "cleo memory observe 'the job saw it' --title job",
        'cleo backup add',
        "cleo docs add T7000 --content '# Job note' --slug job-note --type note",
      ]) {
        const done = await unattended(job);
        expect(done.code, done.out).toBe(0);
        expect(done.out).not.toContain(id);
      }
      const bare = await unattended('CLEO_IMPLICIT_SESSION=0 cleo update T7000 --note bare');
      expect(bare.code, bare.out).toBe(0);
      expect(bare.out).toContain('W_SESSION_UNBOUND');
      query(
        `UPDATE tasks_sessions SET last_activity = '${new Date(Date.now() - 36_000_000).toISOString()}' WHERE id = '${id}' RETURNING id`,
      );
      const swept = await unattended('cleo session end --stale 3h --apply');
      expect(swept.code, swept.out).toBe(0);
      expect(session(id), swept.out).toBe('active');
      // A session that the caller names is ended or suspended on purpose, as before.
      for (const [act, status] of [
        ['cleo session end --session', 'ended'],
        ['cleo session suspend', 'suspended'],
      ]) {
        const peer = `ses_202601010006${status === 'ended' ? '00_aaaaa1' : '01_aaaaa2'}`;
        await insert(peer, 'peer', Date.now());
        await bindTerminalToSession(peer, root, [
          {
            key: `harness:claude:${process.pid}@${readProcessEntry(process.pid)?.startedAt}|env:CLAUDE_CODE_SESSION_ID=race-peer`,
            source: 'process',
            kind: 'harness',
          },
        ]);
        const named = await unattended(`${act} ${peer}`);
        expect(named.code, named.out).toBe(0);
        expect(session(peer), named.out).toBe(status);
      }
      // Another session's claim and the lead's checkpoint still need an identity.
      for (const act of [
        'cleo claim T7001 --take-over',
        'cleo unclaim T7001 --force-claim',
        'cleo update T7001 --checkpoint-task T7001 --note mine',
        'cleo memory decision-store --decision "Use it" --rationale "It works"',
      ]) {
        const refused = await unattended(act);
        expect(refused.code, refused.out).toBe(24);
      }
      expect(holder('T7001')).toBe(id);
    } finally {
      writeFileSync(join(root, 'stop'), '');
    }
    const still = await lead;
    expect(still.code, still.label).toBe(0);
    expect(still.body.meta.sessionId, still.label).toBe(holder('T7001'));
  }, 180_000);

  it('gives the loser of two simultaneous resumes a command that works', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    await bindTerminalToSession(LEAD, root, [provider, deadHarness]);
    const resume = (name: string, other: string) =>
      shell(
        `cleo session resume ${LEAD} >${name}.json; echo $? >${name}.code; while [ ! -s ${other}.code ]; do sleep 0.1; done; cat ${name}.json; exit $(cat ${name}.code)`,
        { CLAUDE_CODE_SESSION_ID: name },
      );
    const both = await Promise.all([
      resume('conv-one', 'conv-two'),
      resume('conv-two', 'conv-one'),
    ]);
    const losers = both.filter((one) => one.code !== 0);
    expect(losers, both.map((one) => one.label).join('\n')).toHaveLength(1);
    const command = printed(losers[0]?.body.error.fix).at(-1);
    const loser = both[0] === losers[0] ? 'conv-one' : 'conv-two';
    const own = await shell(`${command} >&2 && cleo claim T7001`, {
      CLAUDE_CODE_SESSION_ID: loser,
    });
    expect(own.code, own.label).toBe(0);
    expect(own.body.meta.sessionId, own.label).not.toBe(LEAD);
  }, 180_000);

  it('keeps the lead in its session after /clear beside a row an older release left for a refused copy', async () => {
    const lead = shell(
      [
        'export CLEO_AGENT_ID=lead',
        'cleo session start --agent lead >&2; cleo claim T7001 >&2; touch started',
        'while [ ! -e go ]; do sleep 0.1; done; export CLAUDE_CODE_SESSION_ID=race-cleared',
        'cleo update T7001 --note cleared',
      ].join('\n'),
    );
    await vi.waitFor(() => readFileSync(join(root, 'started')), { timeout: 60_000 });
    leaveRow(process.pid);
    writeFileSync(join(root, 'go'), '');
    const wrote = await lead;
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
  }, 180_000);

  it('gives neither an inherited name nor the old conversation the lead’s session while it runs', async () => {
    // Each nested program is a process of its own, below the lead's, which still runs.
    const nested = (conversation: string, name: string) =>
      `CLAUDE_CODE_SESSION_ID=${conversation} ${root}/claude -c "cleo update T7000 --note ${name} >${name}.json; true" >&2`;
    const lead = await shell(
      [
        'export CLEO_AGENT_ID=lead',
        'cleo session start --agent lead >&2',
        'cleo claim T7001 >&2',
        nested('race-child', 'child'),
        'export CLAUDE_CODE_SESSION_ID=race-cleared',
        'cleo update T7001 --note cleared >&2',
        nested('race-child', 'child-after'),
        nested('race-conversation', 'old'),
        'cleo update T7001 --note still-lead',
      ].join(' && '),
    );
    expect(lead.code, lead.label).toBe(0);
    const own = holder('T7001');
    expect(lead.body.meta.sessionId, lead.label).toBe(own);
    for (const name of ['child', 'child-after', 'old']) {
      const answer = readFileSync(join(root, `${name}.json`), 'utf8');
      expect(JSON.parse(answer).success, `${name}: ${answer}`).toBe(false);
    }
    expect(String(notes())).not.toMatch(/child|old/);

    // The lead's process is gone: its old conversation gets the session back.
    const old = { CLEO_AGENT_ID: 'lead' };
    const first = await shell('cleo update T7000 --note back', old);
    const command = first.code === 0 ? 'true' : `cleo session resume ${own}`;
    if (first.code !== 0) expect(first.body.error.fix, first.label).toContain(command);
    const back = await shell(`${command} >&2 && cleo update T7001 --note back`, old);
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(own);
  }, 180_000);

  it.each([
    ['claude', 'CLAUDE_CODE_SESSION_ID', undefined],
    ['claude', 'CLAUDE_CODE_SESSION_ID', 'lead'],
    ['codex', 'CODEX_THREAD_ID', undefined],
    ['codex', 'CODEX_THREAD_ID', 'lead'],
  ])(
    'keeps a lead that exported its session id in its session after /clear: %s, %s, named %s',
    async (program, conversation, name) => {
      const caller = { CLAUDE_CODE_SESSION_ID: undefined, [conversation]: 'race-first' };
      const wrote = await shell(
        [
          // No start inside $(…): that forks a second process of the harness.
          'cleo session start --agent lead --field /data/id > lead.id && read id < lead.id',
          'cleo claim T7001 >&2',
          `export CLEO_SESSION_ID=$id ${conversation}=race-cleared${name ? ` CLEO_AGENT_ID=${name}` : ''}`,
          ...['briefing', 'session status', 'current'].map((read) => `cleo ${read} >&2`),
          'cleo update T7001 --note cleared',
        ].join(' && '),
        caller,
        program,
      );
      expect(wrote.code, wrote.label).toBe(0);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
      // Its process is gone. Changed by T16276: a helper inherits the exported id too, so another
      // conversation continues the session only after the resume that its refusal names.
      const id = String(holder('T7001'));
      const later = { ...caller, [conversation]: 'race-other', CLEO_SESSION_ID: id };
      const refused = await shell('cleo update T7000 --note other', later, program);
      expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
      expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${id}'`);
      expect(notes()).not.toContain('other');
      const other = await shell(
        `cleo session resume ${id} >&2 && cleo update T7000 --note other`,
        later,
        program,
      );
      expect(other.code, other.label).toBe(0);
      expect(other.body.meta.sessionId, other.label).toBe(id);
      expect(holder('T7001')).toBe(id);
    },
    180_000,
  );

  it('gives the claims back after /clear, with the printed command, in the running process', async () => {
    const wrote = await shell(
      "cleo session start --agent lead >&2 && cleo claim T7001 >&2 && export CLAUDE_CODE_SESSION_ID=race-cleared && cleo update T7000 --note cleared >first.json && $(grep -o 'cleo session resume ses_[0-9a-z_]*' first.json) >&2 && cleo update T7001 --note back",
    );
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    expect(line(wrote, 'W_SESSION_ACTING') ?? '', wrote.label).not.toContain(
      'without an agent name',
    );
  }, 180_000);

  it.each([
    undefined,
    'lead',
  ])('names the earlier lead and a way back after a codex thread changed, named %s', async (name) => {
    const wrote = await shell(
      [
        'cleo session start --agent lead >&2 && cleo claim T7001 >&2',
        `export CODEX_THREAD_ID=race-codex-new${name ? ` CLEO_AGENT_ID=${name}` : ''}`,
        '{ cleo update T7000 --note refused >refused.json; cat refused.json >&2; }',
        "eval $(grep -o 'export CLEO_SESSION_ID=ses_[0-9a-z_]*' refused.json)",
        'cleo update T7001 --note back',
      ].join(' && '),
      { CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: 'race-codex' },
      'codex',
    );
    expect(wrote.code, wrote.label).toBe(0);
    expect(wrote.body.meta.sessionId, wrote.label).toBe(holder('T7001'));
    const refused = JSON.parse(readFileSync(join(root, 'refused.json'), 'utf8'));
    expect(refused.error.fix).toContain("(agent 'lead')");
    expect(String(notes())).not.toContain('refused');
  }, 180_000);

  it('gives another harness a command that works at once after its conversation changed', async () => {
    const codex = { CLAUDE_CODE_SESSION_ID: undefined, CODEX_THREAD_ID: 'race-codex' };
    const refused = await shell(
      'cleo session start --agent lead >&2 && cleo claim T7001 >&2 && export CODEX_THREAD_ID=race-codex-new && cleo update T7000 --note cleared',
      codex,
      'codex',
    );
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    const [command = ''] = printed(refused.body.error.fix);
    const next = await shell(
      `${command} >&2 && cleo update T7000 --note cleared`,
      { ...codex, CODEX_THREAD_ID: 'race-codex-new' },
      'codex',
    );
    expect(next.code, next.label).toBe(0);
  }, 180_000);

  it('prints only commands that run where they are printed', async () => {
    await insert(LEAD, 'lead', Date.now() - 60_000);
    const elsewhere = 'env:CLAUDE_CODE_SESSION_ID=race-earlier';
    const row = { source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' } as const;
    await bindTerminalToSession(LEAD, root, [{ key: elsewhere, ...row }]);
    // With work of its own: the printed starts below give the caller a session, and one without
    // claims would then be its second one.
    await claim('T7001', LEAD);
    // Unknown liveness: unbound write, taken name, another session's end and resume.
    for (const text of [
      'cleo update T7000 --note unbound',
      'cleo session start --agent lead',
      `cleo session end --session ${LEAD}`,
      `cleo session resume ${LEAD}`,
      `CLEO_SESSION_ID=${LEAD} cleo update T7000 --note crossed`,
    ]) {
      const refused = await shell(text);
      expect(refused.code, refused.label).not.toBe(0);
      expect(refused.label).not.toMatch(/Session ses_\S+ started/);
      expect(refused.body.error.fix, refused.label).not.toMatch(/<[a-z ]+>/);
      const commands = printed(refused.body.error.fix);
      expect(commands.length, refused.label).toBeGreaterThan(0);
      for (const command of commands) {
        const ran = await shell(command);
        expect(ran.code, `${text}\n${ran.label}`).toBe(0);
      }
    }
    // The same taken name once its holder is proven gone.
    await bindTerminalToSession(LEAD, root, [
      {
        key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${elsewhere}`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    const taken = await shell('cleo session start --agent lead');
    expect(taken.code, taken.label).not.toBe(0);
    expect(taken.body.error.fix, taken.label).toContain(`cleo session resume ${LEAD}`);
    for (const command of printed(taken.body.error.fix)) {
      const ran = await shell(command);
      expect(ran.code, `${command}\n${ran.label}`).toBe(0);
    }
  }, 300_000);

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

  it.each([
    ['a write in the same conversation', 'race-worker', 'cleo update T7000 --note restarted'],
    [
      'a resume and a write in a new conversation, with its agent name',
      'race-restarted',
      'cleo session resume $CLEO_SESSION_ID && cleo update T7000 --note restarted',
      'worker',
    ],
    ['a resume in a new conversation', 'race-restarted', 'cleo session resume $CLEO_SESSION_ID'],
    ['a resume without a conversation', undefined, 'cleo session resume $CLEO_SESSION_ID'],
  ])(
    'T15922: records the process of a killed worker that restarted by its session id alone, by %s',
    async (_how, conversationId, act, agent?: string) => {
      const killed = await shell(
        'cleo session start --field /data/id --agent worker > worker.id && read id < worker.id && export CLEO_SESSION_ID=$id && cleo claim T7001 && kill -9 $$',
        { CLAUDE_CODE_SESSION_ID: 'race-worker' },
      );
      expect(killed.code, killed.label).toBe(137);
      const worker = String(holder('T7001'));
      const caller = {
        CLAUDE_CODE_SESSION_ID: conversationId,
        CLEO_SESSION_ID: worker,
        CLEO_AGENT_ID: agent,
      };
      expect(await isSessionProvenGone(worker, root)).toBe(true);
      await insert(LEAD, 'lead', Date.now());
      const accessor = await getTaskAccessor(root);
      /** The lead's take-over after seven quiet minutes. */
      const takeOver = async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 7 * 60_000 });
        try {
          return await accessor.claimTask('T7001', {
            sessionId: LEAD,
            agentId: null,
            mode: 'take-over',
          });
        } finally {
          vi.useRealTimers();
        }
      };
      const bindings = () => query('SELECT * FROM session_terminal_bindings ORDER BY binding_key');
      const before = bindings();
      const read = await shell('cleo show T7000', caller);
      expect(read.code, read.label).toBe(0);
      expect(bindings()).toEqual(before);
      // T16276: only its own conversation continues by the id alone; anyone else may have inherited it.
      if (conversationId !== 'race-worker') {
        const refused = await shell('cleo update T7000 --note inherited', caller);
        expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
        expect(refused.body.error.fix, refused.label).toContain(`'cleo session resume ${worker}'`);
        expect(notes()).not.toContain('inherited');
        expect(bindings()).toEqual(before);
      }

      // One command in the new process, then a long silent build.
      const restarted = shell(
        `${act}; echo $? > acted; echo $$ > worker.pid; while [ ! -e stop ]; do sleep 0.1; done; cleo update T7000 --note still && kill -9 $$`,
        caller,
      );
      try {
        await vi.waitFor(() => expect(existsSync(join(root, 'worker.pid'))).toBe(true), {
          timeout: 60_000,
          interval: 100,
        });
        if (readFileSync(join(root, 'acted'), 'utf8').trim() !== '0') {
          writeFileSync(join(root, 'stop'), '');
          expect.fail((await restarted).label);
        }
        expect((await sessionsHeldByBindings([worker], root)).get(worker)).toBe('live-harness');
        await expect(takeOver()).rejects.toMatchObject({ code: 35 });
        expect(holder('T7001')).toBe(worker);
        // A second process with the same id is a copy, and never takes the first one's place.
        const copy = await shell('cleo update T7000 --note second', caller);
        expect(copy.body.error?.codeName, copy.label).toBe('E_SESSION_AMBIGUOUS');
        const elsewhere = await shell('cleo update T7000 --note second', {
          ...caller,
          CLAUDE_CODE_SESSION_ID: 'race-copy',
        });
        expect(elsewhere.code, elsewhere.label).not.toBe(0);
        expect(notes()).not.toContain('second');
      } finally {
        writeFileSync(join(root, 'stop'), '');
        const done = await restarted;
        expect(done.code, done.label).toBe(137);
      }
      expect(notes()).toContain('still');
      expect(await isSessionProvenGone(worker, root)).toBe(true);
      // Restarts replace the dead process instead of piling up rows.
      const rows = bindings().length;
      const resume = conversationId ? '' : 'cleo session resume $CLEO_SESSION_ID >&2 && ';
      const again = await shell(`${resume}cleo update T7000 --note again`, caller);
      expect(again.code, again.label).toBe(0);
      expect(bindings()).toHaveLength(rows);
      // With the last process gone too, the lease is free.
      await takeOver();
      expect(holder('T7001')).toBe(LEAD);
    },
    180_000,
  );

  it.each([
    ['the same conversation', 'race-conversation'],
    ['a new conversation', 'race-second'],
  ])(
    'T15922: lets a second live process write in an unnamed session in %s, and records it once the first died',
    async (_where, conversationId) => {
      const at = (name: string) => join(root, name);
      const reached = (name: string) =>
        vi.waitFor(() => expect(existsSync(at(name))).toBe(true), {
          timeout: 60_000,
          interval: 100,
        });
      const pause = (name: string) => `while [ ! -e ${name} ]; do sleep 0.1; done`;
      const recorded = (id: string) =>
        query(`SELECT binding_key AS k FROM session_terminal_bindings WHERE session_id = '${id}'`)
          .map((row) => /^harness:claude:(\d+)@/.exec(String(row['k']))?.[1])
          .filter((pid) => pid !== undefined);
      const first = shell(
        `cleo session start --field /data/id > s.id && cleo update T7000 --note one; echo $$ > first.pid; ${pause('first.end')}`,
      );
      let second: Promise<Result> | undefined;
      try {
        await reached('first.pid');
        const id = readFileSync(at('s.id'), 'utf8').trim();
        const pid = readFileSync(at('first.pid'), 'utf8').trim();
        expect(recorded(id)).toEqual([pid]);
        second = shell(
          `cleo update T7000 --note two; echo $$ > second.pid; ${pause('second.go')}; cleo update T7000 --note three; echo $? > third; ${pause('second.end')}`,
          { CLAUDE_CODE_SESSION_ID: conversationId, CLEO_SESSION_ID: id },
        );
        await reached('second.pid');
        expect(notes()).toContain('two');
        expect(recorded(id)).toEqual([pid]);
        const still = await sessionsHeldByBindings([id], root);
        expect(still.get(id)).toBe('live-harness');

        writeFileSync(at('first.end'), '');
        await first;
        expect(await isSessionProvenGone(id, root)).toBe(true);
        writeFileSync(at('second.go'), '');
        await reached('third');
        expect(notes()).toContain('three');
        expect(recorded(id)).toContain(readFileSync(at('second.pid'), 'utf8').trim());
        expect((await sessionsHeldByBindings([id], root)).get(id)).toBe('live-harness');
      } finally {
        for (const name of ['first.end', 'second.go', 'second.end']) writeFileSync(at(name), '');
        await Promise.all([first, second]);
      }
    },
    180_000,
  );

  it('T15922: lets others write by id in an unnamed session without a process, and changes no record', async () => {
    await insert(WORKER, null, Date.now());
    await bindTerminalToSession(WORKER, root, [provider]);
    const held = `SELECT * FROM session_terminal_bindings WHERE session_id = '${WORKER}'`;
    const before = query(held);
    const wrote = await shell('cleo update T7000 --note byid', {
      CLAUDE_CODE_SESSION_ID: undefined,
      CLEO_SESSION_ID: WORKER,
    });
    expect(query(held), wrote.label).toEqual(before);
    const crossed = await shell('cleo update T7000 --note crossed', {
      CLAUDE_CODE_SESSION_ID: 'race-second',
      CLEO_SESSION_ID: WORKER,
    });
    expect(crossed.code, crossed.label).toBe(0);
    expect(crossed.body.meta.sessionId, crossed.label).toBe(WORKER);
    expect(query(held), crossed.label).toEqual(before);
    const back = await cli('update', 'T7000', '--note', 'holder');
    expect(back.code, back.label).toBe(0);
    expect(back.body.meta.sessionId, back.label).toBe(WORKER);
  }, 120_000);

  it('T15876: never acts as an older session here through an exported id that ended', async () => {
    const other = (await cli('session', 'start', '--agent', 'other')).body.data.id;
    await insert(WORKER, 'worker', Date.now());
    const accessor = await getTaskAccessor(root);
    const [ended] = (await accessor.loadSessions({})).filter((s) => s.id === WORKER);
    await accessor.upsertSingleSession({
      ...ended!,
      status: 'ended',
      endedAt: new Date().toISOString(),
    });
    const env = { CLEO_SESSION_ID: WORKER };
    const refused = await shell('cleo claim T7001', env);
    expect(refused.body.error?.codeName, refused.label).toBe('E_SESSION_UNBOUND');
    expect(holder('T7001')).toBeNull();
    const command = printed(refused.body.error.fix).find((c) => c.includes('session start'));
    const pasted = await shell(`${command} >&2 && cleo claim T7001`, env);
    expect(pasted.code, pasted.label).toBe(0);
    expect(holder('T7001')).not.toBe(other);
    expect(holder('T7001')).not.toBe(WORKER);
  }, 120_000);

  it('names the actor after a start by name only, and stays quiet for a caller that names itself', async () => {
    const started = await cli('session', 'start', '--agent', 'worker');
    expect(started.code, started.label).toBe(0);
    expect(line(started, 'W_SESSION_CONVERSATION'), started.label).toBeUndefined();
    for (let restart = 0; restart < 2; restart++) {
      const wrote = await cli(...write);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(started.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toContain("agent 'worker'");
    }
    for (const named of [
      { CLEO_SESSION_ID: started.body.data.id },
      { CLEO_SESSION_ID: started.body.data.id, CLEO_AGENT_ID: 'worker' },
    ]) {
      const wrote = await shell('cleo update T7000 --note named', named);
      expect(wrote.body.meta.sessionId, wrote.label).toBe(started.body.data.id);
      expect(line(wrote, 'W_SESSION_ACTING'), wrote.label).toBeUndefined();
    }
  }, 120_000);
});
