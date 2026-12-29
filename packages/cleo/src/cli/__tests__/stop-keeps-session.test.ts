/**
 * T13962 (T13913 regression): a real bound session in a real store stays
 * active across two `cleo hook stop` runs, and the next mutation's session
 * gate passes without `cleo session resume`.
 *
 * @task T13962
 * @task T13913
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// session start refreshes GLOBAL provider instruction files; never touch the
// developer's real files from a test.
vi.mock('@cleocode/core/injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import { sessionStart } from '@cleocode/core/session/engine-ops.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '@cleocode/core/sessions/session-id.js';
import { TERMINAL_KEY_SOURCES } from '@cleocode/core/sessions/terminal-identity.js';
import {
  getSession,
  requireBoundSession,
  resolveBoundSession,
} from '@cleocode/core/store/session-store.js';
import { addTask } from '@cleocode/core/tasks/add.js';
import { createClaimHeartbeat } from '../../dispatch/middleware/claim-heartbeat.js';
import type { DispatchRequest } from '../../dispatch/types.js';
import { type HookIo, runHookCli } from '../hook-entry.js';

/** Every env var the session resolvers read, cleared so the host terminal cannot leak in. */
const IDENTITY_ENV_VARS: readonly string[] = [
  ...SESSION_ENV_KEY_PRECEDENCE,
  ...TERMINAL_KEY_SOURCES.flatMap((s) =>
    s.qualifierEnvVar ? [s.envVar, s.qualifierEnvVar] : [s.envVar],
  ),
];

const TERMINAL = { CLAUDE_CODE_SESSION_ID: 'claude-t13962' };

describe('a turn end keeps the bound session (T13962)', () => {
  let project: string;
  let home: string;

  beforeEach(async () => {
    for (const name of IDENTITY_ENV_VARS) vi.stubEnv(name, undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    // No ancestry: the harness that runs this suite must not decide whose id
    // the fixture carries (T15661).
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    project = await mkdtemp(join(tmpdir(), 'cleo-t13962-'));
    home = await mkdtemp(join(tmpdir(), 'cleo-t13962-home-'));
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('HOME', home);
    await mkdir(join(project, '.cleo', 'backups', 'operational'), { recursive: true });
    await writeFile(
      join(project, '.cleo', 'config.json'),
      JSON.stringify({ lifecycle: { mode: 'off' }, verification: { enabled: false } }),
    );
    for (const [name, value] of Object.entries(TERMINAL)) vi.stubEnv(name, value);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    try {
      const { closeAllDatabases } = await import('@cleocode/core/store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    await rm(project, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  });

  it('two Stops leave the session active and the mutation gate passes without resume', async () => {
    const started = await sessionStart(project, {
      scope: 'global',
      name: 't13962',
      agentHandle: 't13962',
    });
    expect(started.success).toBe(true);
    const id = started.data?.id ?? '';

    const io: HookIo = {
      readStdin: async () => JSON.stringify({ session_id: 'claude-t13962', cwd: project }),
      writeStdout: () => {},
      writeStderr: () => {},
      env: { ...TERMINAL, CLEO_GOAL_TICK: 'off', CLEO_ASK_ENFORCE: 'off' },
      cwd: project,
    };
    expect(await runHookCli(['stop', '--provider', 'claude-code'], io)).toBe(0);
    expect(await runHookCli(['stop', '--provider', 'claude-code'], io)).toBe(0);

    expect((await getSession(id, project))?.status).toBe('active');
    // The gate every mutation goes through still finds this terminal's session,
    // and a real mutation succeeds without `cleo session resume`.
    expect((await requireBoundSession('test', project))?.id).toBe(id);
    const added = await addTask(
      {
        // A fresh project's first task must be a root saga (T11811).
        type: 'saga',
        title: 'Saga created after two turn ends',
        description: 'Proves the bound session survived two Stop hooks (T13962).',
        acceptance: [
          'AC1: created without a session resume',
          'AC2: the session is still active',
          'AC3: the terminal binding still resolves',
        ],
      },
      project,
    );
    expect(added.task.id).toMatch(/^T\d+$/);
  });

  const lead = 't15649-terminal-lead';
  const startBoundSession = async (agentHandle: string) => {
    // AgentMBX names this harness session as the project's live lead.
    await writeFile(
      join(project, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id: 't15649-stop', name: 'Stop fixture' }),
    );
    const state = {
      key: 't15649-stop',
      epoch: 1,
      state: 'live',
      evidence: null,
      head: {
        agent: lead,
        host: 'box',
        kind: 'owner',
        authority: 'owner',
        exp: '2099-01-01T00:00:00.000Z',
      },
      liveness: {
        scope: 'native',
        state: 'active',
        authoritative: true,
        heartbeat_age_s: 1,
        stale_after_s: 600,
        session: { cli: 'claude', session_id: TERMINAL.CLAUDE_CODE_SESSION_ID },
      },
    };
    const binary = join(project, 'agentmbx');
    const incumbent = async (agent: string) => {
      state.head.agent = agent;
      await writeFile(
        binary,
        `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 9\necho probe >> '${project}/probes'\necho '${JSON.stringify(state)}'\n`,
        { mode: 0o700 },
      );
    };
    await incumbent(lead);
    vi.stubEnv('CLEO_AGENTMBX_BIN', binary);
    const started = await sessionStart(project, {
      scope: 'global',
      name: agentHandle,
      agentHandle,
    });
    const id = started.data?.id ?? '';
    const writeStderr = vi.fn();
    const io: HookIo = {
      readStdin: async () => '',
      writeStdout: () => {},
      writeStderr,
      env: { ...TERMINAL },
      cwd: project,
    };
    return { id, io, writeStderr, incumbent };
  };

  // The first command of this file loads the checkpoint modules, which can outlast the response
  // budget. The notice then waits for the next command, so a case about its text allows more.
  const UNHURRIED_MS = 10_000;
  const command = async (
    sessionId: string,
    gateway: DispatchRequest['gateway'],
    budgetMs?: number,
  ) => {
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    const { heartbeatCliSession } = await import('../../dispatch/adapters/cli.js');
    const { drainWarnings, formatSuccess, takeWarningReceipt } = await import(
      '@cleocode/core/output'
    );
    const { awaitBackgroundOps } = await import('@cleocode/core/store/background-ops');
    drainWarnings();
    const req: DispatchRequest = {
      gateway,
      sessionId,
      domain: 'tasks',
      operation: gateway === 'query' ? 'show' : 'update',
      params: {},
      source: 'cli',
      requestId: 'req-t15942',
    };
    const response = await createClaimHeartbeat(heartbeatCliSession, budgetMs)(req, async () => ({
      meta: { ...req, timestamp: new Date().toISOString(), duration_ms: 1 },
      success: true,
      data: {},
    }));
    const envelope = formatSuccess(response.data, undefined, 'tasks.' + req.operation);
    // The CLI confirms a notice once the envelope was written.
    takeWarningReceipt()?.();
    await awaitBackgroundOps();
    return envelope;
  };

  it.each([
    'mutate',
    'query',
  ] as const)('T15942 an unflagged %s reports an unavailable lead check once in the command envelope', async (gateway) => {
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    expect(await command(id, gateway, UNHURRIED_MS)).toContain('W_LEAD_NOT_RECORDED');
    expect(await command(id, gateway, UNHURRIED_MS)).not.toContain('W_LEAD_NOT_RECORDED');
  });

  it('T15942 a misbound command looks up its seat once without offering the lead identity', async () => {
    const { id } = await startBoundSession('t15764-worker');
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    await writeFile(join(project, 'probes'), '');
    const output = await command(id, 'mutate', UNHURRIED_MS);
    expect(output).toContain('W_LEAD_NOT_RECORDED');
    expect(output).not.toContain('start --agent ' + lead);
    expect(await readFile(join(project, 'probes'), 'utf8')).toEqual('probe\n');
    const check = 'cleo session board --lead';
    expect(output).toContain(check);
    const { runCommand } = await import('citty');
    const { sessionCommand } = await import('../commands/session.js');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runCommand(sessionCommand, { rawArgs: check.split(' ').slice(2) });
    const board = stdout.mock.calls.map(([line]) => String(line)).join('');
    expect(board).toContain('leadTransfer');
    expect(board).toContain('"authorized":false');
    expect(output).toContain('read-only check');
    expect(output).not.toContain('cleo session resume');
    expect((await resolveBoundSession(project))?.session.id).toBe(id);
  });

  it('T15942 a clean terminal cannot assume an occupied conversation by naming the lead', async () => {
    const { id } = await startBoundSession('t15764-worker');
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ID', lead);
    const { runCommand } = await import('citty');
    const { sessionCommand } = await import('../commands/session.js');
    const { isLeadSession } = await import('@cleocode/core/sessions/lead-checkpoint.js');
    const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor.js');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runCommand(sessionCommand, { rawArgs: ['start', '--agent', lead] });
    const sessions = await (await getTaskAccessor(project)).loadSessions({ status: 'active' });
    const fresh = sessions.find((session) => session.agentHandle === lead);
    if (!fresh) throw new Error('missing independent session');
    vi.stubEnv('CLEO_SESSION_ID', fresh.id);
    expect(await isLeadSession(project, fresh)).toBe(false);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', TERMINAL.CLAUDE_CODE_SESSION_ID);
    expect(await isLeadSession(project, fresh)).toBe(false);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    expect((await resolveBoundSession(project))?.session.id).toBe(id);
    expect((await getSession(id, project))?.status).toBe('active');
  });

  it('T15942 a timed-out AgentMBX lookup neither denies the lead nor records a checkpoint', async () => {
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    await writeFile(join(project, 'agentmbx'), '#!/bin/sh\nexec /bin/sleep 2\n');
    // Unknown is not a refusal: a real lead was told it is no lead whenever the answer was slow.
    expect(await command(id, 'query')).not.toContain('W_LEAD_NOT_RECORDED');
    const { readLeadCrashCheckpoint } = await import('@cleocode/core/sessions/lead-checkpoint.js');
    expect(await readLeadCrashCheckpoint(project)).toBeNull();
  });

  it('T15942 a check slower than the response budget still saves before the process ends', async () => {
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    const binary = join(project, 'agentmbx');
    const answer = await readFile(binary, 'utf8');
    await writeFile(binary, answer.replace('\necho probe', '\n/bin/sleep 0.4\necho probe'));
    const { readLeadCrashCheckpoint } = await import('@cleocode/core/sessions/lead-checkpoint.js');
    const { awaitLocalWriteOps } = await import('@cleocode/core/store/background-ops.js');
    expect(await command(id, 'query')).not.toContain('W_LEAD_NOT_RECORDED');
    // What the CLI teardown waits for before it closes the store.
    await awaitLocalWriteOps();
    expect(await readLeadCrashCheckpoint(project)).toMatchObject({ sessionId: id });
  });

  it.each([
    'separate',
    'child',
  ])('T15942 resumes a verified earlier lead without ending a misbound %s worker or taking its claim', async (kind) => {
    // A main checkout, whichever kind of checkout runs the suite, inside a live Claude Code.
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const { setCallerDirectory } = await import('@cleocode/core/sessions/terminal-identity.js');
    setCallerDirectory(project);
    onTestFinished(() => setCallerDirectory(null));
    const harness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      argv0: 'claude',
      stdio: 'ignore',
    });
    onTestFinished(() => void harness.kill());
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(harness.pid ?? 1);
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    const { bindTerminalToSession } = await import('@cleocode/core/store/session-store.js');
    const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor.js');
    const { runCommand } = await import('citty');
    const { sessionCommand } = await import('../commands/session.js');
    const accessor = await getTaskAccessor(project);
    const original = await getSession(id, project);
    if (!original) throw new Error('lead session missing');
    const added = await addTask(
      {
        type: 'saga',
        title: 'Work held by the worker',
        description: 'Switching the terminal must preserve the worker and its claim.',
        acceptance: ['AC1: bound', 'AC2: active', 'AC3: claim retained'],
      },
      project,
    );
    // .19 left the earlier owner's agent-qualified key but moved the bare key.
    vi.stubEnv('CLEO_AGENT_ID', lead);
    await bindTerminalToSession(id, project);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    const worker = 'ses_20261225122112_da671d';
    await accessor.upsertSingleSession({
      ...original,
      id: worker,
      agentHandle: 't15764-worker',
      agentIdentifier: 't15764-worker',
      name: 't15764-worker',
      ...(kind === 'child' && { parentSessionId: id }),
      startedAt: new Date().toISOString(),
    });
    await bindTerminalToSession(worker, project);
    await accessor.claimTask(added.task.id, {
      sessionId: worker,
      agentId: 't15764-worker',
      mode: 'acquire',
    });
    expect((await resolveBoundSession(project))?.session.id).toBe(worker);
    const output = await command(worker, 'mutate', UNHURRIED_MS);
    const fix = /cleo session resume (ses_[a-zA-Z0-9_]+)/.exec(output);
    expect(fix?.[1], output).toBe(id);
    if (!fix) throw new Error('missing switch');
    if (kind === 'child') {
      // AgentMBX is asked for the notice alone, so not again once it was shown.
      expect(await command(worker, 'mutate')).not.toContain('W_LEAD_NOT_RECORDED');
      expect(await readFile(join(project, 'probes'), 'utf8')).toBe('probe\n');
    }
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await runCommand(sessionCommand, { rawArgs: fix[0].split(' ').slice(2) });
    expect((await resolveBoundSession(project))?.session.id).toBe(id);
    stdout.mockClear();
    await runCommand(sessionCommand, { rawArgs: ['status'] });
    expect(stdout.mock.calls.map(([line]) => String(line)).join('')).toContain(id);
    expect((await getSession(worker, project))?.status).toBe('active');
    expect((await accessor.loadSingleTask(added.task.id))?.claim?.sessionId).toBe(worker);
  });

  it('T15942 a slow local read cannot consume the next command warning after output closed', async () => {
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    const links = await import('@cleocode/core/tasks/pr-link.js');
    const list = links.latestPrLinks;
    vi.spyOn(links, 'latestPrLinks').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      return list(...args);
    });
    const first = await command(id, 'mutate');
    await new Promise((resolve) => setTimeout(resolve, 450));
    const next = await command(id, 'mutate');
    expect(first).not.toContain('W_LEAD_ACTION');
    expect(next).toContain('W_LEAD_ACTION');
    expect(next).toContain('project.resumeAnchors');
    expect(next).toContain('cleo update <continuation-id>');
  });

  it('T15942 every lead read counts unsaved work per checkout until it is gone', async () => {
    const { id } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=F',
          '-c',
          'user.email=f@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd, stdio: 'ignore' },
      );
    git(project, 'init', '-qb', 'main');
    await writeFile(join(project, '.git', 'info', 'exclude'), '.cleo\nagentmbx\nprobes\n');
    await writeFile(join(project, 'base.txt'), 'base');
    git(project, 'add', 'base.txt');
    git(project, 'commit', '-qm', 'base');
    git(home, 'init', '-q', '--bare', 'origin.git');
    git(project, 'remote', 'add', 'origin', join(home, 'origin.git'));
    git(project, 'push', '-qu', 'origin', 'main');
    const tree = join(home, 'T15');
    git(project, 'worktree', 'add', '-qb', 'task/T15', tree);

    const { runCommand } = await import('citty');
    const { sessionCommand } = await import('../commands/session.js');
    const { resumeCommand } = await import('../commands/resume.js');
    const { drainWarnings } = await import('@cleocode/core/output');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const notices = async () => {
      const found: (string | undefined)[] = [];
      for (const [command, ...rawArgs] of [
        [sessionCommand, 'board', '--lead'],
        [sessionCommand, 'board', '--lead', '--crash-checkpoint'],
        [resumeCommand, '--no-prs', '--no-mbx'],
      ] as const) {
        drainWarnings();
        stdout.mockClear();
        await runCommand(command, { rawArgs: [...rawArgs] });
        const { meta } = JSON.parse(stdout.mock.calls.map(([line]) => String(line)).join(''));
        const warnings: { code: string; message: string }[] = meta.warnings ?? [];
        found.push(warnings.find(({ code }) => code === 'W_UNSAVED_WORK')?.message);
      }
      return found;
    };
    expect(await notices()).toEqual([undefined, undefined, undefined]);

    // T16216: an MCP read must carry its own notice without queuing paths for the next caller.
    const { SessionHandler } = await import('../../dispatch/domains/session.js');
    const handler = new SessionHandler();
    const mcpWarnings = async (params: Record<string, boolean>) => {
      drainWarnings();
      const reply = await handler.query('board', params, 'mcp');
      expect(reply.success).toBe(true);
      expect(drainWarnings()?.some((w) => w.code === 'W_UNSAVED_WORK')).not.toBe(true);
      return reply.meta.warnings;
    };
    const resume = { resume: true, mbx: false, prs: false };
    expect(await mcpWarnings(resume)).toBeUndefined();

    await writeFile(join(project, 'base.txt'), 'changed');
    await writeFile(join(tree, 'new.txt'), 'new');
    git(tree, 'commit', '-q', '--allow-empty', '-m', 'local');
    for (const notice of [...(await notices()), ...(await notices())]) {
      expect(notice).toMatch(
        /: 1 changed, author unknown; .*T15 \(T15\): 1 untracked, 1 unpushed commits\./,
      );
      expect(notice).toContain('cleo doctor worktrees');
      expect(notice).not.toContain('new.txt');
    }

    for (const params of [resume, { lead: true }, { lead: true, crashCheckpoint: true }] as const) {
      expect(await mcpWarnings(params)).toEqual([
        {
          code: 'W_UNSAVED_WORK',
          message:
            'Work in 2 of 2 checkouts exists only on this machine. Run cleo doctor worktrees.',
        },
      ]);
    }

    // A large store blocks this process for longer than Git may take (T16024).
    const board = await import('@cleocode/core/sessions/resume-board.js');
    const { liveGitProcessCount } = await import('@cleocode/core/git/bounded-git.js');
    const busy = async () => {
      for (let i = 0; i < 100 && !liveGitProcessCount(); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      // Outside a timer callback, as after a file read: expired timers then run before Git's output.
      await new Promise((resolve) => setImmediate(resolve));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
    };
    const { readResumeLead, readLeadCheckpointRecovery, computeLeadContinuity } = board;
    const beside = [
      vi.spyOn(board, 'readResumeLead').mockImplementation(async (...args) => {
        await busy();
        return readResumeLead(...args);
      }),
      vi.spyOn(board, 'readLeadCheckpointRecovery').mockImplementation(async (...args) => {
        await busy();
        return readLeadCheckpointRecovery(...args);
      }),
      vi.spyOn(board, 'computeLeadContinuity').mockImplementation(async (...args) => {
        await busy();
        return computeLeadContinuity(...args);
      }),
    ];
    for (const notice of await notices())
      expect(notice).toMatch(/: 1 changed, .*: 1 untracked, 1 /);
    for (const spy of beside) {
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    }

    // A machine short of memory runs Git slowly. The first read after a crash must still count.
    const slow = join(home, 'slow');
    await mkdir(slow);
    // Drop only this delay wrapper so a Git shim cannot delegate back into it.
    await writeFile(
      join(slow, 'git'),
      `#!/bin/sh\n/bin/sleep 0.25\nPATH="\${PATH#*:}" exec git "$@"\n`,
      {
        mode: 0o700,
      },
    );
    vi.stubEnv('PATH', `${slow}:${process.env['PATH']}`);
    for (const notice of await notices())
      expect(notice).toMatch(/: 1 changed, .*: 1 untracked, 1 /);
    // Five sequential Git calls at 250 ms each exceed the shared MCP budget.
    expect(await mcpWarnings(resume)).toMatchObject([
      {
        code: 'W_UNSAVED_WORK',
        message: expect.stringContaining('2 of 2 checkouts were not fully checked'),
      },
    ]);
    vi.stubEnv('PATH', process.env['PATH']?.slice(slow.length + 1));

    // The checkout of a saved task may hold the dead lead's work, so say which one is unreadable.
    const added = await addTask(
      {
        type: 'saga',
        title: 'Work of the dead lead',
        description: 'Its checkout can no longer be read.',
        acceptance: ['AC1: named', 'AC2: counted', 'AC3: readable again'],
      },
      project,
    );
    const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor.js');
    await (await getTaskAccessor(project)).claimTask(added.task.id, {
      sessionId: id,
      agentId: lead,
      mode: 'acquire',
    });
    const damaged = join(home, added.task.id);
    git(project, 'worktree', 'add', '-qb', `task/${added.task.id}`, damaged);
    const link = await readFile(join(damaged, '.git'), 'utf8');
    await writeFile(join(damaged, '.git'), 'gitdir: /nowhere\n');
    for (const notice of await notices())
      expect(notice).toMatch(
        new RegExp(`1 of 3 checkouts were not fully checked, among them \\S*${added.task.id} `),
      );
    expect(await mcpWarnings(resume)).toEqual([
      {
        code: 'W_UNSAVED_WORK',
        message:
          'Work in 2 of 3 checkouts exists only on this machine. 1 of 3 checkouts were not fully checked. Run cleo doctor worktrees.',
      },
    ]);
    await writeFile(join(damaged, '.git'), link);

    git(project, 'checkout', '--', 'base.txt');
    await rm(join(tree, 'new.txt'));
    git(tree, 'push', '-q', 'origin', 'task/T15');
    expect(await notices()).toEqual([undefined, undefined, undefined]);
  }, 90_000);

  it.each([
    false,
    true,
  ])('T15942 Stop never writes as a parentless worker holding an old conversation binding (prior checkpoint %s)', async (previous) => {
    const worker = 't15764-worker';
    const { id, io, writeStderr, incumbent } = await startBoundSession(worker);
    const { readLeadCrashCheckpoint, refreshLeadCrashCheckpoint } = await import(
      '@cleocode/core/sessions/lead-checkpoint.js'
    );
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    expect(process.env.CLEO_SESSION_ID).toBeUndefined();
    expect(await resolveBoundSession(project, io.env)).toMatchObject({
      via: 'terminal',
      session: { id, status: 'active', agentHandle: worker },
    });
    expect((await getSession(id, project))?.parentSessionId ?? null).toBeNull();
    if (previous) {
      // The session really held the seat once. Its old checkpoint cannot authorize a new Stop.
      await incumbent(worker);
      expect(await refreshLeadCrashCheckpoint(project, id, { nowMs: Date.now() - 120_000 })).toBe(
        'refreshed',
      );
      await incumbent(lead);
    }
    const before = await readLeadCrashCheckpoint(project);
    expect(
      await runHookCli(['stop', '--provider', 'claude-code', '--refresh-lead-checkpoint'], io),
    ).toBe(0);
    expect((await readLeadCrashCheckpoint(project))?.at).toBe(before?.at);
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining('skipped: not-lead'));
    expect((await getSession(id, project))?.status).toBe('active');
  });

  it('refreshes a terminal-bound lead without CLEO_SESSION_ID', async () => {
    const { id, io, writeStderr } = await startBoundSession(lead);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    const { readLeadCrashCheckpoint } = await import('@cleocode/core/sessions/lead-checkpoint.js');
    // The declared role alone is refused.
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    expect(await runHookCli(['stop', '--refresh-lead-checkpoint'], io)).toBe(0);
    expect(await readLeadCrashCheckpoint(project)).toBeNull();
    expect(writeStderr).toHaveBeenCalledWith(expect.stringContaining('skipped: not-lead'));
    writeStderr.mockClear();

    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    expect(await runHookCli(['stop', '--refresh-lead-checkpoint'], io)).toBe(0);
    expect(await readLeadCrashCheckpoint(project)).toMatchObject({ sessionId: id, intent: null });
    expect(writeStderr).not.toHaveBeenCalled();
  });
});
