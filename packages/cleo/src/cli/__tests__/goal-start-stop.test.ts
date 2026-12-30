/**
 * One `cleo goal start` in an unwired project, then the harness's Stop: the hook it
 * wrote must reach the goal's tick, on the real runtime (T15908).
 *
 * @task T15908
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COPY_WAIT_MS, copyGoals } from '@cleocode/core/goal/copy.js';
import { resumeGoal } from '@cleocode/core/goal/resume.js';
import { startGoal } from '@cleocode/core/goal/start.js';
import { delegatedGoalProvider } from '@cleocode/core/goal/start-authority.js';
import { TERMINAL_KEY_SOURCES } from '@cleocode/core/sessions/terminal-identity.js';
import { createTestDb, type TestDbEnv } from '@cleocode/core/store/__tests__/test-db-helper';
import { listSessionBindingKeys, setSessionSpawnedBy } from '@cleocode/core/store/session-store.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  processStopDispatchDeps,
  type StopDispatchProvider,
  stopDispatch,
} from '../stop-dispatch-entry.js';

const cli = join(
  dirname(
    createRequire(new URL('../../../../core/package.json', import.meta.url)).resolve(
      '@cleocode/goal/status',
    ),
  ),
  'cli.js',
);
const SESSION = 'harness-1';
const dist = fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url));
let env: TestDbEnv;
let root: string;
let goal: string;

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  goal = join(root, '.cleo', 'goals', 'ship-a');
  mkdirSync(goal, { recursive: true });
  writeFileSync(
    join(goal, 'goal.yaml'),
    [
      'schema: goal/v1',
      'id: ship-a',
      'title: Ship A',
      'intent: {verbatim: Keep the release on hold until the receipt arrives.}',
      'outcome: done.txt exists',
      'non_goals: [anything else]',
      'criteria:',
      '  - {id: C1, statement: s, essential: true, check: {kind: command, run: "test -f done.txt"}}',
      '',
    ].join('\n'),
  );
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'home'));
  writeFileSync(join(bin, 'cleo-goal'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, {
    mode: 0o755,
  });
  for (const key of ['CLEO_AGENT_ROLE', 'CLEO_AGENT_ID', 'CLEO_HOOK_PROVIDER', 'KIMI_CODE_HOME'])
    vi.stubEnv(key, undefined);
  for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
  vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
  // Every config, cache and state path stays inside the temp project.
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, join(root, 'home'));
  vi.stubEnv('CLEO_HOME', join(root, '.cleo-home'));
  vi.stubEnv('CODEX_HOME', join(root, 'home', '.codex'));
  vi.stubEnv('XDG_DATA_HOME', join(root, 'data'));
  vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
  vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`);
  vi.stubEnv('CLEO_SESSION_ID', 'ses_orch');
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  writeFileSync(join(root, '.gitignore'), '*\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'x');
  const at = new Date().toISOString();
  for (const id of ['ses_orch', 'ses_child'])
    await env.accessor.upsertSingleSession({
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: at,
      lastActivity: at,
    });
  expect(await setSessionSpawnedBy('ses_child', 'ses_orch', root)).toBe(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

const readRun = () => JSON.parse(readFileSync(join(goal, 'run.json'), 'utf8'));
const turn = (): number => readRun().turn;

async function deliverStop(provider: StopDispatchProvider, session: string) {
  const stopEnv = { ...process.env, CLEO_AGENT_ROLE: 'worker', CLEO_ASK_ENFORCE: 'off' };
  const input = JSON.stringify(
    provider === 'antigravity'
      ? {
          conversationId: session,
          workspacePaths: [root],
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        }
      : { session_id: session, stop_hook_active: false, cwd: root },
  );
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  try {
    const deps = processStopDispatchDeps(provider, stopEnv);
    const inline = vi.spyOn(deps, 'tickInProcess');
    const external = vi.spyOn(deps, 'runTick');
    const answer = await stopDispatch(input, stopEnv, {
      ...deps,
      stateDir: join(root, 'state'),
    });
    // A skipped dispatch would also return an empty answer for a late Stop.
    const tick = external.mock.calls.length ? external : inline;
    expect(tick).toHaveResolvedWith(expect.objectContaining({ status: 0 }));
    return answer;
  } finally {
    cwd.mockRestore();
  }
}

describe('cleo goal start, then Stop (T15908)', () => {
  const cases: [StopDispatchProvider, string, string][] = [
    ['claude-code', 'CLAUDE_CODE_SESSION_ID', '.claude/settings.local.json'],
    ['codex', 'CODEX_THREAD_ID', 'home/.codex/hooks.json'],
    ['antigravity', 'ANTIGRAVITY_CONVERSATION_ID', '.agents/hooks.json'],
  ];
  it.each(cases)(
    '%s: the hook the start wrote advances the goal',
    async (provider, key, file) => {
      vi.stubEnv(key, SESSION);
      expect(existsSync(join(root, file))).toBe(false);
      expect(await startGoal('ship-a', root)).toMatchObject({
        success: true,
        data: { wiring: { status: 'installed', target: join(root, file) } },
      });
      const wired = readFileSync(join(root, file), 'utf8');
      const named = /cleo hook stop --provider ([a-z-]+)/.exec(wired)?.[1];
      expect(named).toBe(provider);

      const before = turn();
      const { stdout } = await deliverStop(provider, SESSION);
      expect(JSON.parse(stdout)).toMatchObject({
        decision: provider === 'antigravity' ? 'continue' : 'block',
      });
      expect(turn()).toBe(before + 1);
    },
    45_000,
  );
});

it('T16658: only the new holder advances a goal recovered across harnesses', async () => {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
  const started = await startGoal('ship-a', root);
  if (!started.success) throw new Error(started.error.message);
  await deliverStop('claude-code', SESSION);
  expect(turn()).toBe(1);
  const yaml = readFileSync(join(goal, 'goal.yaml'));
  expect(await copyGoals(root, { slug: 'ship-a', wait: COPY_WAIT_MS })).toMatchObject([
    { id: expect.any(String), notStored: [] },
  ]);
  renameSync(goal, join(root, 'previous-folder'));

  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', 'replacement');
  const moved = await resumeGoal(root, { slug: 'ship-a', from: SESSION });
  expect(moved).toMatchObject({
    success: true,
    data: {
      restored: true,
      notStored: [],
      handover: {
        runId: started.data.runId,
        ownerText: 'Keep the release on hold until the receipt arrives.',
        turn: 1,
        from: { harness: 'claude', sessionID: SESSION },
        to: { harness: 'codex', sessionID: 'replacement' },
      },
    },
  });
  expect(readFileSync(join(goal, 'goal.yaml'))).toEqual(yaml);

  vi.stubEnv('CODEX_THREAD_ID', undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
  expect(await resumeGoal(root, { slug: 'ship-a' })).toMatchObject({
    error: { code: 'E_TAKEOVER_HOLDER_LIVE' },
  });
  expect(await deliverStop('claude-code', SESSION)).toEqual({ stdout: '' });
  expect(turn()).toBe(1);

  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  vi.stubEnv('CODEX_THREAD_ID', 'replacement');
  const resumed = await deliverStop('codex', 'replacement');
  expect(JSON.parse(resumed.stdout)).toMatchObject({ decision: 'block' });
  expect(turn()).toBe(2);
}, 45_000);

it('T16658: only one of three concurrent replacements can advance the run', async () => {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
  const started = await startGoal('ship-a', root);
  if (!started.success) throw new Error(started.error.message);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
  const before = readRun();

  // resumeGoal invokes the runtime synchronously. Separate CLIs can actually contend.
  const attempt = async (id: string) => {
    const child = spawn(process.execPath, [dist, 'goal', 'resume', 'ship-a', '--from', SESSION], {
      cwd: root,
      env: {
        ...process.env,
        CODEX_THREAD_ID: id,
        CLEO_ROOT: root,
        CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
        CLEO_AGENTMBX_DISABLE: '1',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 30_000,
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    const [code] = await once(child, 'close');
    return { id, code, answer: JSON.parse(stdout) };
  };
  const replies = await Promise.all(['first', 'second', 'third'].map(attempt));
  // Two callers can both report success even when only one holder survives on disk.
  const winners = replies.filter(({ answer }) => answer.success);
  expect(winners.map(({ id }) => id)).toHaveLength(1);
  const [winner] = winners;
  if (!winner) throw new Error('No successful takeover');
  expect(winner.code).toBe(0);
  expect(winner.answer.data.handover).toMatchObject({
    runId: started.data.runId,
    to: { sessionID: winner.id },
  });
  const saved = {
    runId: started.data.runId,
    revision: before.revision + 1,
    bound: { sessionID: winner.id },
    turn: before.turn,
  };
  expect(readRun()).toMatchObject(saved);
  for (const loser of replies.filter(({ answer }) => !answer.success)) {
    expect(loser.code).toBeGreaterThan(0);
    expect(loser.answer.error.code).toMatch(/^E_TAKEOVER_(HOLDER_CHANGED|STALE)$/);
    vi.stubEnv('CODEX_THREAD_ID', loser.id);
    expect(await deliverStop('codex', loser.id)).toEqual({ stdout: '' });
    expect(readRun()).toMatchObject(saved);
  }
  vi.stubEnv('CODEX_THREAD_ID', winner.id);
  const resumed = await deliverStop('codex', winner.id);
  expect(JSON.parse(resumed.stdout)).toMatchObject({ decision: 'block' });
  expect(turn()).toBe(1);
}, 45_000);

describe('the command that records a --session target (T15908)', () => {
  it('does nothing in another conversation and records the harness in the target', async () => {
    const draft = join(goal, 'goal.yaml');
    writeFileSync(
      draft,
      readFileSync(draft, 'utf8').replace(
        /check: \{.*\}\}/,
        'check: {kind: verifier, ask: "ok?"}}',
      ),
    );
    vi.stubEnv('CODEX_THREAD_ID', 'caller');
    const refused = await startGoal('ship-a', root, 'target');
    if (refused.success) throw new Error('Expected a refusal');
    const command = /`(\[ .*)`/.exec(refused.error.fix ?? '')?.[1] ?? '';
    expect(command).toContain('cleo session resume');

    writeFileSync(
      join(root, 'bin', 'cleo'),
      `#!/bin/sh\necho ran >> "${join(root, 'ran')}"\nexec "${process.execPath}" "${dist}" "$@"\n`,
      { mode: 0o755 },
    );
    // CLEO trusts a harness id only below that harness, so the shell runs under its name.
    for (const harness of ['codex', 'claude']) symlinkSync('/bin/bash', join(root, 'bin', harness));
    const run = (harness: 'codex' | 'claude', own: Record<string, string>) =>
      spawnSync(join(root, 'bin', harness), ['-c', `${command}; exit $?`], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          CODEX_THREAD_ID: undefined,
          CLEO_ROOT: root,
          CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
          CLEO_AGENTMBX_DISABLE: '1',
          ...own,
        },
      });
    const bindings = async () =>
      JSON.stringify([...(await listSessionBindingKeys(['ses_orch', 'ses_child'], root))]);
    const before = await bindings();
    // Other conversations, one nested in the target, and a shell without an id.
    for (const [harness, other] of [
      ['claude', { CLAUDE_CODE_SESSION_ID: 'other' }],
      ['codex', { CODEX_THREAD_ID: 'other' }],
      ['claude', { CODEX_THREAD_ID: 'target', CLAUDE_CODE_SESSION_ID: 'nested' }],
      ['codex', {}],
    ] as const)
      expect(run(harness, { ...other, CLEO_SESSION_ID: 'ses_child' }).status).not.toBe(0);
    expect(existsSync(join(root, 'ran'))).toBe(false);
    expect(await bindings()).toBe(before);
    expect(await delegatedGoalProvider(root, 'target')).toBeUndefined();

    const recorded = run('codex', { CODEX_THREAD_ID: 'target', CLEO_SESSION_ID: 'ses_child' });
    expect(recorded.stdout).toContain('"success":true');
    expect(await delegatedGoalProvider(root, 'target')).toBe('codex');
  }, 60_000);
});
