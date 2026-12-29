/**
 * Shared set-up of the start-race suites (T15876): real CLI processes on one throwaway store.
 * The suites are split so that no file dominates a CI shard (T16073).
 */
import { spawnSync } from 'node:child_process';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { readProcessEntry } from '@cleocode/core/sessions/terminal-identity';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases, getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { endGroups, guardGroups, spawnGroup } from './process-groups.js';

export const PACKAGE = join(import.meta.dirname, '../../../..');
export const CLI = join(PACKAGE, 'dist/cli/index.js');
export const PROJECT = 'start-race';
/** Below init, so the harness running this suite is no ancestor of the CLI. */
export const NEUTRAL = `/bin/sh -c 'n=0; while kill -0 "$0" 2>/dev/null; do [ $((n+=1)) -gt 6000 ] && exit 124; sleep 0.01; done; "$@" 3>&-; echo $? >&3' $$ "$@" &`;
export let root: string;

/** One `cleo` command as agent `lead` of one Claude conversation, on throwaway homes only. */
export const cleo = (...args: string[]) => run([process.execPath, CLI, ...args]);

/** `argv` as one caller; `caller` overrides the conversation, agent and session it inherits. */
export async function run(argv: string[], caller: NodeJS.ProcessEnv = {}, stdin = '') {
  const home = join(root, 'home');
  const child = spawnGroup('/bin/sh', ['-c', NEUTRAL, 'neutral', ...argv], {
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

export const helperStart = () =>
  cleo('session', 'start', '--scope', 'global', '--name', 'helper', '--agent', 'helper');

export const query = (sql: string) => getNativeTasksDb(root)!.prepare(sql).all();

export async function addTask(id: string) {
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
export async function crash(id: string, taskId: string) {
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

/** Fresh project, home and environment for every test of the calling file. */
export function useRaceProject(): void {
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-start-race-')));
    guardGroups(`${root}.groups`);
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
    endGroups();
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

export const LEAD = 'ses_20260101000000_aaaaaa';
export const WORKER = 'ses_20260101000100_bbbbbb';
export const conversation = 'env:CLAUDE_CODE_SESSION_ID=race-conversation';
export const provider = {
  key: conversation,
  source: 'CLAUDE_CODE_SESSION_ID',
  kind: 'provider',
} as const;
export const deadHarness = {
  key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${conversation}`,
  source: 'process',
  kind: 'harness',
} as const;
export const plain = { CLEO_AGENT_ID: undefined };
/** Shell text as CLEO printed it, run in one harness process; the next call has restarted. */
export const shell = (text: string, caller: NodeJS.ProcessEnv = {}, program = 'claude') =>
  run([join(root, program), '-c', `${text}; exit $?`], {
    ...plain,
    PATH: `${root}/bin:${process.env['PATH']}`,
    ...caller,
  });
export const cli = (...args: string[]) => shell(`cleo ${args.map((arg) => `'${arg}'`).join(' ')}`);
export const write = ['update', 'T7000', '--note', 'plain write'];
export type Result = Awaited<ReturnType<typeof cli>>;
export const line = (result: Result, code: string): string | undefined =>
  result.body.meta?.warnings?.find((w: { code: string }) => w.code === code)?.message;
export const notes = () =>
  query("SELECT notes_json AS n FROM tasks_tasks WHERE id = 'T7000'")[0]?.['n'];
export const session = (id: string) =>
  query(`SELECT status FROM tasks_sessions WHERE id = '${id}'`)[0]?.['status'];
export const holder = (task: string) =>
  query(`SELECT claimed_by_session AS id FROM tasks_tasks WHERE id = '${task}'`)[0]?.['id'];

export async function insert(id: string, name: string | null, at: number, notes?: string[]) {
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
export const claim = async (task: string, sessionId: string) =>
  (await getTaskAccessor(root)).claimTask(task, { sessionId, agentId: null, mode: 'acquire' });

/** A store as an older release left it: the worker's start moved the conversation. */
export async function taken(lead: 'bound' | 'unbound' | 'implicit') {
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
export async function leadSwitchesBack(command: string, lead = LEAD, from: typeof shell = shell) {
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
export function workerIsIntact(worker = WORKER) {
  expect(session(worker)).toBe('active');
  expect(holder('T7001')).toBe(worker);
}

/** Every quoted shell command of a refusal or warning, as printed. */
export const printed = (text: string) =>
  [...text.matchAll(/'((?:unset [A-Z_ ]+ && |export [^']*&& )*cleo [^']+)'/g)].map(
    ([, command = '']) => command,
  );

/** A lead whose session lives in a linked worktree crashed; then someone wrote there without a name. */
export async function crashInWorktree() {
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

/** The row an older release left on the lead's session for a live copy it had refused. */
export const leaveRow = (pid: number) =>
  getNativeTasksDb(root)
    ?.prepare(
      "INSERT INTO session_terminal_bindings (binding_key, session_id, bound_by_provider, key_kind, key_source) SELECT ? || substr(binding_key, instr(binding_key, '|')), session_id, 1, key_kind, key_source FROM session_terminal_bindings WHERE key_kind = 'harness' LIMIT 1",
    )
    .run(`harness:claude:${pid}@${readProcessEntry(pid)?.startedAt}`);

/** Shell text as cron or launchd runs it: a bare environment, below init, outside any harness. */
export async function unattended(text: string) {
  writeFileSync(join(root, 'job.sh'), `{ ${text}; } >job.out 2>&1; echo $? >job.code\n`);
  rmSync(join(root, 'job.code'), { force: true });
  const home = join(root, 'home');
  const env = { PATH: `${root}/bin:${process.env['PATH']}`, HOME: home, CLEO_HOME: home };
  const off = { CLEO_DAEMON_DISABLE: '1', CLEO_DISABLE_AUTO_SYNC: '1', CLEO_WARM: '0' };
  const start = spawnGroup('/bin/sh', ['-c', '(nohup /bin/sh job.sh >/dev/null 2>&1 &)'], {
    cwd: root,
    env: { ...env, ...off },
    stdio: 'ignore',
  });
  await once(start, 'close');
  const code = () => {
    const file = join(root, 'job.code');
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  };
  await vi.waitFor(() => expect(code()).not.toBe(''), { timeout: 60_000, interval: 100 });
  return { code: Number(code()), out: readFileSync(join(root, 'job.out'), 'utf8') };
}

/** {@link useRaceProject}, plus two tasks and one program per harness on the PATH. */
export function useSharedConversation(): void {
  useRaceProject();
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
}

/** The lead as it named itself under v2026.12.19 (T16097). */
export const named = { CLEO_AGENT_ID: 'lead' };
/** Shell text that waits for a file (`-s`: with content), for longer than any test may take. */
export const until = (name: string, is = '-e') =>
  `n=0; while [ ! ${is} ${name} ]; do [ $((n+=1)) -gt 3000 ] && exit 124; sleep 0.1; done`;
/** Waits until a program wrote a file. */
export const seen = (name: string) =>
  vi.waitFor(() => expect(existsSync(join(root, name))).toBe(true), 60_000);

/** v2026.12.19 kept the agent row with `CLEO_AGENT_ID` set, else the conversation's own. */
export async function startUnder19(caller: NodeJS.ProcessEnv = named) {
  const agent = caller === named;
  const started = await shell('cleo session start --agent lead >&2 && cleo claim T7001', caller);
  expect(started.code, started.label).toBe(0);
  query(
    `DELETE FROM session_terminal_bindings WHERE key_kind <> '${agent ? 'agent' : 'provider'}' RETURNING session_id`,
  );
  expect(query('SELECT binding_key AS k FROM session_terminal_bindings')).toEqual([
    { k: agent ? `${conversation}|agent:lead` : conversation },
  ]);
  return String(holder('T7001'));
}

/** What a refused caller must leave as it was. */
export const kept = () =>
  [
    'SELECT * FROM session_terminal_bindings ORDER BY rowid',
    'SELECT id, status, claimed_by_session, lease_expires_at, notes_json FROM tasks_tasks ORDER BY id',
    'SELECT id, status, ended_at FROM tasks_sessions ORDER BY id',
    "SELECT value FROM tasks_schema_meta WHERE key = 'lead_checkpoint'",
  ].map(query);

/** The tasks of `work`, with T7001 as the declared continuation, so that it takes a checkpoint. */
export const prepareWork = async () => {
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

/** Two helpers that resumed under v2026.12.19: again a conversation each and no process. */
export const recordHelpers = (after = 3_600_000) => {
  for (const helper of ['race-helper', 'race-helper-2'])
    query(
      `INSERT INTO session_terminal_bindings (binding_key, session_id, key_kind, key_source, bound_by_provider, bound_at) SELECT replace(binding_key, 'race-conversation', '${helper}'), session_id, key_kind, key_source, bound_by_provider, '${new Date(Date.now() + after).toISOString()}' FROM session_terminal_bindings WHERE binding_key LIKE '%race-conversation%' RETURNING session_id`,
    );
};
