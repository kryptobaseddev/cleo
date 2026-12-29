/**
 * Stable session identity for harnesses without a terminal key (T12864 · epic T12497).
 *
 * Kimi, aider, cron and one-shot ssh export no
 * per-session / per-tab variable, and they run every tool call in a fresh
 * `bash -c`, so the immediate parent pid changes on each call. The identity is
 * the nearest LONG-LIVED ancestor instead: the harness process (past the
 * throwaway shells), an interactive or script shell, or a platform job id
 * (GitHub Actions, GitLab CI, an ssh login with a tty).
 *
 * Proves:
 *  1. Repeated `bash -c` calls from one simulated harness resolve one key, and
 *     end to end: `session start` in one call, then the next call (a new
 *     `bash -c`, new immediate ppid) is bound to that session and can start a task.
 *  2. Two harness processes never share a key or a session.
 *  3. A pid-1 / init ancestor (daemon, systemd / launchd job) yields no key:
 *     the caller is unidentified and keeps the legacy single-session guard.
 *  4. Shells that outlive the call (interactive, login, script) are the key;
 *     an unreadable shell command line yields no key.
 *  5. CI and ssh env keys: GitHub Actions per job, GitLab per job, ssh per login tty.
 *  6. Review of #1750: a generic host (node / python orchestrator, IDE extension
 *     host) identifies nobody unless CLEO_AGENT_ID names the agent; a daemon
 *     spawning cleo directly is not skipped to the human's shell; option
 *     arguments before -c; npx; harnesses below a shared env key stay apart.
 *  7. A nested harness is never taken for the outer one whose provider id it
 *     inherits; an unprovable one is refused (T15661).
 *
 * @task T12864
 * @epic T12497
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProcessAncestor,
  ResolveTerminalKeysOptions,
  TerminalKey,
} from '../terminal-identity.js';

/** The simulated process tree and the pid `cleo`'s parent has for the current call. */
const sim: {
  table: Record<number, ProcessAncestor & { args?: string }>;
  ppid: number;
  env: Record<string, string>;
} = { table: {}, ppid: 0, env: {} };

vi.mock('node:child_process', { spy: true });

// Live identity resolution reads the simulated tree instead of the real one.
vi.mock('../terminal-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../terminal-identity.js')>();
  return {
    ...actual,
    resolveTerminalKeys: (options?: ResolveTerminalKeysOptions): TerminalKey[] =>
      actual.resolveTerminalKeys(
        options ?? {
          env: sim.env,
          ppid: sim.ppid,
          lookupProcess: (pid) => sim.table[pid] ?? null,
          lookupArgs: (pid) => sim.table[pid]?.args ?? null,
        },
      ),
  };
});

// session start refreshes GLOBAL provider instruction files; never touch them.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import * as mbx from '../../orchestrate/agentmbx.js';
import { sessionEnd, sessionStart, sessionStatus } from '../../session/engine-ops.js';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  bindTerminalToSession,
  ensureAgentSession,
  findSessionStartConflicts,
  getSession,
  listSessions,
  resolveBoundSessionId,
} from '../../store/session-store.js';
import { startTask } from '../../task-work/index.js';
import { IMPLICIT_SESSION_NOTE, startImplicitSession } from '../orphan-recovery.js';
import { generateSessionId, SESSION_ENV_KEY_PRECEDENCE } from '../session-id.js';
import * as terminalIdentity from '../terminal-identity.js';
import {
  isCommandStringShell,
  resolveTerminalKeys,
  TERMINAL_KEY_SOURCES,
} from '../terminal-identity.js';

const T = 'Tue Sep 30 12:00:00 2026';

/** A process-table row. */
function proc(
  pid: number,
  ppid: number,
  command: string,
  args?: string,
): ProcessAncestor & { args?: string } {
  return { pid, ppid, startedAt: `${T} #${pid}`, command, ...(args ? { args } : {}) };
}

/**
 * Two harnesses (python Kimi / aider style, pids 100 and 200) launched from an
 * IDE process, plus a daemon under launchd. Each tool call adds a fresh
 * `bash -c` and a `node` (cleo's launcher) with new pids.
 */
function baseTable(): Record<number, ProcessAncestor & { args?: string }> {
  return {
    1: proc(1, 0, 'launchd'),
    50: proc(50, 1, 'Code Helper'),
    100: proc(100, 50, 'python3.12', 'python3.12 /Users/dev/.local/bin/kimi --yolo'),
    200: proc(200, 50, 'python3.12', 'python3.12 -m aider'),
  };
}

let nextPid = 1000;
/** Simulate one tool call from `harnessPid`: harness → `bash -c` → `pnpm` → cleo. */
function call(harnessPid: number): void {
  const shell = nextPid++;
  const launcher = nextPid++;
  sim.table[shell] = proc(shell, harnessPid, 'bash', "/bin/bash -c 'cleo start T1'");
  sim.table[launcher] = proc(launcher, shell, 'pnpm');
  sim.ppid = launcher;
}

function liveKey(): string | undefined {
  return resolveTerminalKeys()[0]?.key;
}

let root: string;

beforeEach(async () => {
  sim.env = {};
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  for (const s of TERMINAL_KEY_SOURCES) vi.stubEnv(s.envVar, undefined);
  for (const name of SESSION_ENV_KEY_PRECEDENCE) vi.stubEnv(name, undefined);
  sim.table = baseTable();
  root = await mkdtemp(join(tmpdir(), 'cleo-t12864-'));
  const cleoDir = join(root, '.cleo');
  await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
  await writeFile(
    join(cleoDir, 'config.json'),
    JSON.stringify({
      enforcement: { session: { requiredForMutate: false } },
      lifecycle: { mode: 'off' },
      verification: { enabled: false },
    }),
  );
  const acc = await getTaskAccessor(root);
  for (const id of ['T1', 'T2'])
    await acc.upsertSingleTask({
      id,
      title: `task ${id}`,
      description: 'T12864 fixture',
      status: 'pending',
      priority: 'medium',
      acceptance: ['first', 'second', 'third'],
      createdAt: '2026-09-30T00:00:00Z',
    });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
  } catch {
    /* ignore */
  }
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
});

describe('harness-ancestor key (T12864)', () => {
  it('is the same across repeated bash -c calls from one harness, with a changing immediate ppid', () => {
    call(100);
    const first = liveKey();
    const firstPpid = sim.ppid;
    call(100);
    call(100);
    expect(sim.ppid).not.toBe(firstPpid);
    expect(liveKey()).toBe(first);
    expect(first).toBe(`harness:kimi:100@${T} #100`);
  });

  it('differs between two harness processes', () => {
    call(100);
    const a = liveKey();
    call(200);
    expect(liveKey()).toBe(`harness:aider:200@${T} #200`);
    expect(liveKey()).not.toBe(a);
  });

  it('keys a node harness (Gemini CLI style) past the bash -c, even though node is a launcher', () => {
    sim.table[300] = proc(300, 50, 'node', 'node /usr/local/bin/gemini');
    call(300);
    expect(liveKey()).toBe(`harness:gemini:300@${T} #300`);
  });

  it('skips wrappers and nested command shells (timeout, sh -c inside bash -c)', () => {
    sim.table[400] = proc(400, 100, 'bash', 'bash -lc "timeout 60 sh -c cleo"');
    sim.table[401] = proc(401, 400, 'timeout');
    sim.table[402] = proc(402, 401, 'sh', 'sh -c cleo');
    sim.ppid = 402;
    expect(liveKey()).toBe(`harness:kimi:100@${T} #100`);
  });

  it('stops at a long-lived shell: interactive, login, or a script (CI step, cron script)', () => {
    sim.table[500] = proc(500, 50, 'zsh', '-zsh');
    sim.ppid = 500;
    expect(liveKey()).toBe(`proc:500@${T} #500`);
    sim.table[510] = proc(
      510,
      50,
      'bash',
      '/bin/bash --noprofile --norc -eo pipefail /tmp/step.sh',
    );
    sim.ppid = 510;
    expect(liveKey()).toBe(`proc:510@${T} #510`);
  });

  it('yields NO key when the walk reaches pid 1 / launchd / systemd (daemon or service job)', () => {
    sim.table[600] = proc(600, 1, 'bash', "bash -c 'cleo start T1'");
    sim.ppid = 600;
    expect(resolveTerminalKeys()).toEqual([]);
    sim.table[610] = proc(610, 611, 'sh', 'sh -c cleo');
    sim.table[611] = proc(611, 1, 'systemd');
    sim.ppid = 610;
    expect(resolveTerminalKeys()).toEqual([]);
  });

  it('yields NO key when a shell command line cannot be read', () => {
    sim.table[700] = proc(700, 100, 'bash'); // no args
    sim.ppid = 700;
    expect(resolveTerminalKeys()).toEqual([]);
  });

  it('recognises command-string shells', () => {
    expect(isCommandStringShell("/bin/bash -c 'x'")).toBe(true);
    expect(isCommandStringShell('bash -lc x')).toBe(true);
    expect(isCommandStringShell('/bin/zsh -c source snap && eval x')).toBe(true);
    expect(isCommandStringShell('-zsh')).toBe(false);
    expect(isCommandStringShell('bash -i')).toBe(false);
    expect(isCommandStringShell('bash --norc -eo pipefail /tmp/x.sh')).toBe(false);
    expect(isCommandStringShell('bash script.sh -c')).toBe(false);
  });

  it('MEDIUM-2: an option argument is not the operand (-o, -O, --rcfile before -c)', () => {
    expect(isCommandStringShell("bash -o pipefail -c 'cleo start T1'")).toBe(true);
    expect(isCommandStringShell("bash -O extglob -c 'cleo start T1'")).toBe(true);
    expect(isCommandStringShell("bash --rcfile /tmp/rc -c 'cleo start T1'")).toBe(true);
    expect(isCommandStringShell('bash -o pipefail /tmp/script.sh')).toBe(false);
    expect(isCommandStringShell("fish --command 'cleo x'")).toBe(true);
  });

  it('recognises pwsh, nu and xonsh command forms', () => {
    expect(isCommandStringShell('pwsh -NoProfile -NonInteractive -Command cleo start T1')).toBe(
      true,
    );
    expect(isCommandStringShell('pwsh -NoProfile -NonInteractive')).toBe(false);
    expect(isCommandStringShell("nu -c 'cleo start T1'")).toBe(true);
    expect(isCommandStringShell("nu --commands 'cleo'")).toBe(true);
    expect(isCommandStringShell("/usr/bin/python3 /usr/bin/xonsh -c 'cleo'")).toBe(true);
    // A pwsh -Command layer is skipped on the way to the harness.
    sim.table[450] = proc(450, 100, 'pwsh', 'pwsh -NoProfile -Command cleo');
    sim.ppid = 450;
    expect(liveKey()).toBe(`harness:kimi:100@${T} #100`);
  });

  it('HIGH-1: two agents in one generic node host get NO key (not a shared one)', () => {
    sim.table[900] = proc(900, 50, 'node', 'node /opt/orchestrator/dist/main.js');
    call(900); // agent A shells out
    expect(resolveTerminalKeys()).toEqual([]);
    call(900); // agent B shells out from the same host
    expect(resolveTerminalKeys()).toEqual([]);
  });

  it('HIGH-1: CLEO_AGENT_ID makes each agent of a generic host its own key', () => {
    sim.table[900] = proc(900, 50, 'node', 'node /opt/orchestrator/dist/main.js');
    sim.env = { CLEO_AGENT_ID: 'agent-a' };
    call(900);
    const a = liveKey();
    sim.env = { CLEO_AGENT_ID: 'agent-b' };
    call(900);
    const b = liveKey();
    expect(a).toBe(`harness:main:900@${T} #900#agent=agent-a`);
    expect(b).toBe(`harness:main:900@${T} #900#agent=agent-b`);
  });

  it('HIGH-1: a known harness title gets a key; a shared opencode / agy server and goose do not', () => {
    for (const [pid, title] of [
      [910, 'claude'],
      [911, 'codex exec'],
      [914, 'node /usr/local/lib/node_modules/@sourcegraph/amp/bin/amp'],
      [915, 'cursor-agent -p'],
      [916, 'kimi-code   '],
      [917, '/Users/dev/.opencode/bin/opencode --standalone'],
      [918, 'agy --dangerously-skip-permissions'],
    ] as const) {
      sim.table[pid] = proc(pid, 50, 'x', title);
      call(pid);
      expect(liveKey()).toMatch(new RegExp(`^harness:[a-z-]+:${pid}@`));
    }
    // Multi-session server (opencode serve / attach) and a name collision
    // (pressly/goose, the migration tool): no key, the caller stays unidentified.
    for (const [pid, title] of [
      [912, '/usr/local/bin/opencode serve'],
      [919, 'agy --add-dir /w server run'],
      [913, 'goose up'],
    ] as const) {
      sim.table[pid] = proc(pid, 50, 'x', title);
      call(pid);
      expect(resolveTerminalKeys()).toEqual([]);
    }
  });

  it('T15662: two agents on one OpenCode server get separate keys, each recording the server', () => {
    sim.table[930] = proc(930, 1, 'opencode', '/usr/local/bin/opencode serve --service');
    sim.table[931] = proc(931, 930, 'opencode-pty', '/x/opencode-pty daemon --name n');
    const keysOf = (id: string): string[] => {
      sim.env = { OPENCODE_SESSION_ID: id };
      call(931);
      return resolveTerminalKeys().map((k) => k.key);
    };
    const a = keysOf('ses_a');
    const b = keysOf('ses_b');
    expect(a).toEqual([
      'env:OPENCODE_SESSION_ID=ses_a',
      `harness:opencode:930@${T} #930|env:OPENCODE_SESSION_ID=ses_a`,
    ]);
    expect(b.filter((k) => a.includes(k))).toEqual([]);
  });

  it('T15661: the launcher shells CLEO names are skipped, any other script shell is not', () => {
    const viaLauncher = (host: number): number => {
      const shell = nextPid++;
      const launcher = nextPid++;
      sim.table[shell] = proc(shell, host, 'bash', "bash -c 'cleo start T1'");
      sim.table[launcher] = proc(launcher, shell, 'dash', '/bin/dash /opt/bin/cleo start T1');
      sim.ppid = launcher;
      return launcher;
    };
    const outer = viaLauncher(100);
    sim.env = { CLEO_LAUNCHER_PIDS: String(outer) };
    expect(liveKey()).toBe(`harness:kimi:100@${T} #100`);
    // cleo run by cleo: the launcher prepends its pid, so both are skipped.
    const node = nextPid++;
    sim.table[node] = proc(node, outer, 'node', 'node /opt/bin/cleo.js run -- cleo show T1');
    const inner = viaLauncher(node);
    sim.env = { CLEO_LAUNCHER_PIDS: `${inner} ${outer}` };
    expect(liveKey()).toBe(`harness:kimi:100@${T} #100`);
    // A script shell CLEO did not name is still the caller.
    const script = viaLauncher(100);
    expect(liveKey()).toBe(`proc:${script}@${T} #${script}`);
  });

  it('T15661: the native client between the launcher and node is skipped', () => {
    sim.table[940] = proc(940, 100, 'cleo-warm', '/opt/x/bin/cleo-warm current');
    sim.ppid = 940;
    expect(liveKey()).toBe(`harness:kimi:100@${T} #100`);
  });

  it('HIGH-1 direct exec: a non-harness runtime spawning cleo without a shell is NOT skipped to the human shell', () => {
    sim.table[920] = proc(920, 50, 'zsh', '-zsh'); // the human's interactive shell
    sim.table[921] = proc(921, 920, 'node', 'node /opt/cleo/sentient/tick.js');
    sim.ppid = 921; // execFileSync('cleo', …) straight from the daemon
    expect(resolveTerminalKeys()).toEqual([]);
  });

  it('MEDIUM-3: npx / npm exec is a wrapper, so repeated npx calls keep the harness key', () => {
    const viaNpx = (host: number): void => {
      const shell = nextPid++;
      const npx = nextPid++;
      sim.table[shell] = proc(shell, host, 'bash', "bash -c 'npx cleo start T1'");
      sim.table[npx] = proc(npx, shell, 'node', 'npm exec cleo start T1');
      sim.ppid = npx;
    };
    viaNpx(100);
    const first = liveKey();
    viaNpx(100);
    expect(liveKey()).toBe(first);
    expect(first).toBe(`harness:kimi:100@${T} #100`);
  });

  it('MEDIUM-4: two harnesses under one ssh login (or tab) get distinct, more specific keys', () => {
    sim.env = { SSH_CONNECTION: '10.0.0.2 51234 10.0.0.9 22', SSH_TTY: '/dev/pts/3' };
    call(100);
    const kimi = resolveTerminalKeys();
    call(200);
    const aider = resolveTerminalKeys();
    expect(kimi[0]?.key).toBe(aider[0]?.key); // the shared login key
    expect(kimi[1]?.kind).toBe('harness');
    expect(aider[1]?.kind).toBe('harness');
    expect(kimi[1]?.key).not.toBe(aider[1]?.key);
    expect(kimi[1]?.key).toContain('|env:SSH_TTY=');
    // A plain shell under the tab adds nothing: the tab is its identity.
    sim.table[520] = proc(520, 50, 'zsh', '-zsh');
    sim.ppid = 520;
    expect(resolveTerminalKeys().map((k) => k.kind)).toEqual(['terminal']);
  });
});

describe('provider ids inherited from an outer harness (T15661)', () => {
  const KIMI = { KIMI_CODE_SESSION_ID: 'k1' };
  const OPENCODE = { OPENCODE_SESSION_ID: 'o1' };
  const CLAUDE = { CLAUDE_CODE_SESSION_ID: 'c1' };
  const CODEX = { CODEX_THREAD_ID: 'x1' };
  const AGY = { ANTIGRAVITY_CONVERSATION_ID: 'a1' };

  /** Command lines from the outermost process to the one that runs cleo in a `bash -c`. */
  function nest(...lines: string[]): number[] {
    let parent = 50;
    const pids = lines.map((args) => {
      const pid = nextPid++;
      sim.table[pid] = proc(pid, parent, args.split(' ')[0] ?? '', args);
      parent = pid;
      return pid;
    });
    call(parent);
    return pids;
  }
  const keys = (): string[] => resolveTerminalKeys().map((k) => k.key);

  it.each([
    ['kimi-code', 'opencode', { ...KIMI, ...OPENCODE }, 'env:OPENCODE_SESSION_ID=o1'],
    ['kimi-code', 'agy', { ...KIMI, ...AGY }, 'env:ANTIGRAVITY_CONVERSATION_ID=a1'],
    ['kimi-code', 'aider', KIMI, null],
    ['opencode', 'agy', { ...OPENCODE, ...AGY }, 'env:ANTIGRAVITY_CONVERSATION_ID=a1'],
    ['opencode', 'amp', OPENCODE, null],
    ['claude', 'kimi-code', { ...CLAUDE, ...KIMI }, 'env:KIMI_CODE_SESSION_ID=k1'],
    ['codex', 'claude', { ...CODEX, ...CLAUDE }, 'env:CLAUDE_CODE_SESSION_ID=c1'],
  ])('%s > %s: only the inner harness names the caller', (outer, inner, env, provider) => {
    sim.env = env;
    const [, , pid] = nest(outer, 'bash -c x', inner);
    const process = `harness:${inner}:${pid}@${T} #${pid}`;
    expect(keys()).toEqual(provider ? [provider, `${process}|${provider}`] : [process]);
  });

  it('a script or unknown program between the harness and cleo changes nothing', () => {
    sim.env = { ...CLAUDE, ...KIMI };
    nest('claude', 'kimi-code', 'python3 build.py');
    expect(keys()).toEqual(['env:KIMI_CODE_SESSION_ID=k1']);
    sim.env = { ...KIMI };
    const [, aider] = nest('kimi-code', 'aider', 'bash deploy.sh');
    expect(keys()).toEqual([`harness:aider:${aider}@${T} #${aider}`]);
  });

  it('is ambiguous, with no pane or tab key, when the nearest harness is unproven', () => {
    const tab = { TERM_SESSION_ID: 'tab' };
    const ambiguous = (env: Record<string, string>, ...lines: string[]): void => {
      sim.env = { ...env, ...tab };
      nest(...lines);
      expect(resolveTerminalKeys().map((k) => k.kind)).toEqual(['ambiguous']);
    };
    // No known harness in the ancestry, several ids.
    ambiguous({ ...KIMI, ...CODEX }, 'node host.js');
    // The unknown program may be the harness that set the Cursor id.
    ambiguous({ ...KIMI, CURSOR_CONVERSATION_ID: 'u1' }, 'kimi-code', 'Cursor-Helper');
    // A shared server that names no conversation of its own.
    ambiguous(KIMI, 'kimi-code', 'opencode serve');
  });

  it('a single id with no known harness in the ancestry is kept (Cursor, detached jobs)', () => {
    sim.env = { CURSOR_CONVERSATION_ID: 'u1' };
    nest('Cursor-Helper');
    expect(keys()).toEqual(['env:CURSOR_CONVERSATION_ID=u1']);
  });

  it('an ambiguous caller is refused with a typed error and never ends the outer session', async () => {
    sim.env = { ...KIMI };
    const [kimi] = nest('kimi-code');
    const lead = await sessionStart(root, { scope: 'global', name: 'lead' });
    expect((await startTask('T1', root)).claim?.sessionId).toBe(lead.data!.id);

    nest('kimi-code', 'opencode serve');
    expect(await resolveBoundSessionId(root)).toBeNull();
    await expect(startTask('T2', root)).rejects.toMatchObject({
      code: ExitCode.SESSION_AMBIGUOUS,
      fix: expect.stringContaining('CLEO_AGENT_ID'),
    });
    const end = await sessionEnd(root);
    expect(end.error?.code).toBe('E_SESSION_AMBIGUOUS');
    expect(end.error?.fix).toContain('CLEO_AGENT_ID');

    call(kimi ?? 0);
    expect(await resolveBoundSessionId(root)).toBe(lead.data!.id);

    // The fix it names works: a named agent gets its own session.
    sim.env = { ...KIMI, CLEO_AGENT_ID: 'child' };
    vi.stubEnv('CLEO_AGENT_ID', 'child');
    nest('kimi-code', 'opencode serve');
    const own = await sessionStart(root, { scope: 'global', agentHandle: 'child' });
    expect(own.error?.message).toBeUndefined();
    expect(await resolveBoundSessionId(root)).toBe(own.data!.id);
    expect(own.data!.id).not.toBe(lead.data!.id);
  });
});

describe('restart in another Orca profile (T15777)', () => {
  async function profile(pid: number, agent?: string, conversation = pid) {
    const dir = join(root, 'orca', String(pid));
    await mkdir(dir, { recursive: true });
    sim.env = { CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: `thread-${conversation}` };
    if (agent) sim.env.CLEO_AGENT_ID = agent;
    vi.stubEnv('CLEO_AGENT_ID', agent);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    for (const [key, value] of Object.entries(sim.env)) vi.stubEnv(key, value);
    sim.table[pid] = proc(pid, 50, 'claude', 'claude');
    call(pid);
  }

  async function crash() {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    await profile(900001);
    const lead = await sessionStart(root, { agentHandle: 'axiom-lead' });
    expect(lead.success).toBe(true);
    const id = lead.data!.id;
    await startTask('T1', root);
    delete sim.table[900001];
    return id;
  }

  it('keeps focus and claims and binds the new process to the same named agent', async () => {
    const id = await crash();
    const acc = await getTaskAccessor(root);
    await acc.upsertSingleSession({
      id: generateSessionId(),
      name: 'implicit claude',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
      notes: [IMPLICIT_SESSION_NOTE],
    });
    await profile(900002, 'axiom-lead', 900001);
    expect(await sessionStatus(root)).toMatchObject({
      success: true,
      data: { bindingSource: 'agent', session: { id }, taskWork: { currentTask: 'T1' } },
    });
    expect(await ensureAgentSession(root)).toBe(id);
    expect((await startImplicitSession(root))?.sessionId).toBe(id);
    expect((await acc.loadSingleTask('T1'))?.claim?.sessionId).toBe(id);
    expect(await listSessions({}, root)).toHaveLength(2);
  });

  it('T15876: an agent name is insufficient to resume a different conversation', async () => {
    const id = await crash();
    await profile(900002, 'axiom-lead');
    expect(await sessionStatus(root)).toMatchObject({
      data: { unbound: true, session: null, hasActiveSession: false },
    });
    expect(await resolveBoundSessionId(root)).toBeNull();
    expect((await (await getTaskAccessor(root)).loadSingleTask('T1'))?.claim?.sessionId).toBe(id);
  });

  it('does not give a crashed Claude session to a Codex agent with the same name', async () => {
    const id = await crash();
    sim.env = { CODEX_THREAD_ID: 'codex-thread', CLEO_AGENT_ID: 'axiom-lead' };
    vi.stubEnv('CLEO_AGENT_ID', 'axiom-lead');
    sim.table[900002] = proc(900002, 50, 'codex', 'codex');
    call(900002);
    expect(await resolveBoundSessionId(root)).toBeNull();
    const own = await ensureAgentSession(root);
    expect(own).toBeTruthy();
    expect(own).not.toBe(id);
    const acc = await getTaskAccessor(root);
    expect((await acc.loadSingleTask('T1'))?.claim?.sessionId).toBe(id);
  });

  it('leaves a namesake in another worktree alone and allows a new session', async () => {
    const id = await crash();
    await bindTerminalToSession(id, root, [
      { kind: 'worktree', key: 'worktree:/other', source: 'cwd' },
    ]);
    await profile(900002, 'axiom-lead');
    expect(await resolveBoundSessionId(root)).toBeNull();
    const own = await ensureAgentSession(root);
    expect(own).toBeTruthy();
    expect(own).not.toBe(id);
    expect((await getSession(id, root))?.status).toBe('active');
  });

  it('offers a new session when the previous harness may still be live', async () => {
    const id = await crash();
    await profile(900002, 'axiom-lead');
    const live = vi.spyOn(terminalIdentity, 'isBindingProcessLive').mockReturnValue(true);
    try {
      // A read is answered without a session, as in 2026.12.19; a write or a start is refused.
      expect(await sessionStatus(root)).toMatchObject({
        success: true,
        data: { unbound: true, otherSessionActive: true, session: null },
      });
      const refused = expect.objectContaining({
        code: ExitCode.SESSION_AMBIGUOUS,
        details: expect.objectContaining({ candidates: [id] }),
        fix: expect.stringMatching(/^(?!.*session resume).*cleo session start/s),
      });
      await expect(ensureAgentSession(root)).rejects.toEqual(refused);
    } finally {
      live.mockRestore();
    }
  });

  it('T15876: even a verified mailbox cannot override a different conversation', async () => {
    const id = await crash();
    await profile(900002);
    const holder = { cli: 'claude', session_id: 'another-thread' };
    const name = 'axiom-lead';
    const client = mbx.createAgentMbxClient(async (args) => ({
      missing: false,
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify(
        args[0] === 'status'
          ? { identity: { state: 'bound', name } }
          : { identities: [{ name, registered: true, retired: false, state: 'held', holder }] },
      ),
    }));
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
    const spy = vi.spyOn(mbx, 'createAgentMbxClient').mockReturnValue(client);
    try {
      expect(await resolveBoundSessionId(root, undefined, { readOnly: true })).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      expect(await resolveBoundSessionId(root)).toBeNull();
      expect(await resolveBoundSessionId(root)).toBeNull();
      expect(spy).toHaveBeenCalledOnce();
      holder.session_id = 'thread-900002';
      vi.setSystemTime(Date.now() + 60_000);
      vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
      expect(await resolveBoundSessionId(root)).toBeNull();
      expect(spy).toHaveBeenCalledOnce();
      vi.stubEnv('CLEO_AGENT_ROLE', undefined);
      expect(await sessionStatus(root)).toMatchObject({
        success: true,
        data: { unbound: true, hasActiveSession: false, session: null },
      });
    } finally {
      vi.useRealTimers();
      spy.mockRestore();
      vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    }
    expect(await resolveBoundSessionId(root)).toBeNull();
    expect((await getSession(id, root))?.status).toBe('active');
  });

  it('refuses an implicit start before changing either candidate, and answers a read without a session', async () => {
    const id = await crash();
    const other = generateSessionId();
    const acc = await getTaskAccessor(root);
    await acc.upsertSingleSession({ ...(await getSession(id, root))!, id: other });
    await profile(900003);
    await bindTerminalToSession(other, root);
    delete sim.table[900003];
    await profile(900002, 'axiom-lead');
    const details = { candidates: [id, other].sort() };
    expect(await sessionStatus(root)).toMatchObject({
      success: true,
      data: { unbound: true, otherSessionActive: true, session: null },
    });
    await expect(startImplicitSession(root)).rejects.toMatchObject({
      code: ExitCode.SESSION_AMBIGUOUS,
      details,
      fix: expect.stringContaining('cleo session resume'),
    });
    await expect(ensureAgentSession(root)).rejects.toMatchObject({ details });
    expect((await listSessions({}, root)).map((s) => [s.id, s.status]).sort()).toEqual(
      details.candidates.map((candidate) => [candidate, 'active']),
    );
    expect((await acc.loadSingleTask('T1'))?.claim?.sessionId).toBe(id);
    expect(await sessionStatus(root, id)).toMatchObject({
      success: true,
      data: { session: { id } },
    });
  });
});

describe('session start then cleo start in separate bash -c calls (T12864 AC1, AC2)', () => {
  it('one harness: the second call is bound to the session the first call started', async () => {
    call(100);
    const started = await sessionStart(root, { scope: 'global', name: 'kimi' });
    expect(started.success).toBe(true);

    call(100); // a new bash -c: new immediate ppid, same harness
    expect(await resolveBoundSessionId(root)).toBe(started.data!.id);
    const res = await startTask('T1', root);
    expect(res.claim?.sessionId).toBe(started.data!.id);

    call(100); // a second session from the same harness is refused as its own
    const again = await sessionStart(root, { scope: 'global', name: 'kimi-2' });
    expect(again.error?.code).toBe('E_SESSION_CONFLICT');
    expect(again.error?.details?.heldVia).toBe('terminal');
  });

  it('MEDIUM-4: two harnesses under one tab env each start their own session', async () => {
    sim.env = { TERM_SESSION_ID: 'w0t0p0:SHARED' };
    call(100);
    const a = await sessionStart(root, { scope: 'global', name: 'kimi' });
    call(200);
    const b = await sessionStart(root, { scope: 'global', name: 'aider' });
    expect(b.error?.message).toBeUndefined();
    call(100);
    expect(await resolveBoundSessionId(root)).toBe(a.data!.id);
    call(200);
    expect(await resolveBoundSessionId(root)).toBe(b.data!.id);
  });

  it('HIGH-1: two agents of one generic host share nothing — both are unidentified', async () => {
    call(100);
    const a = await sessionStart(root, { scope: 'global', name: 'kimi' });
    expect(a.success).toBe(true);
    sim.table[900] = proc(900, 50, 'node', 'node /opt/orchestrator/dist/main.js');
    call(900);
    expect(await resolveBoundSessionId(root)).toBeNull();
    const b = await sessionStart(root, { scope: 'global', name: 'host-agent' });
    expect(b.error?.code).toBe('E_SESSION_CONFLICT');
  });

  it('two harnesses each start their own session and never share one', async () => {
    call(100);
    const a = await sessionStart(root, { scope: 'global', name: 'kimi' });
    call(200);
    const b = await sessionStart(root, { scope: 'global', name: 'aider' });
    expect(b.error?.message).toBeUndefined();
    expect(b.data!.id).not.toBe(a.data!.id);

    call(100);
    expect(await resolveBoundSessionId(root)).toBe(a.data!.id);
    call(200);
    expect(await resolveBoundSessionId(root)).toBe(b.data!.id);
  });

  it('a caller under pid 1 is unidentified and keeps the single-session guard', async () => {
    call(100);
    const a = await sessionStart(root, { scope: 'global', name: 'kimi' });
    expect(a.success).toBe(true);

    sim.table[800] = proc(800, 1, 'sh', 'sh -c cleo');
    sim.ppid = 800;
    const active = (await (await getTaskAccessor(root)).loadSessions()).filter(
      (s) => s.status === 'active',
    );
    const verdict = await findSessionStartConflicts(active, root);
    expect(verdict.identified).toBe(false);
    const res = await sessionStart(root, { scope: 'global', name: 'daemon' });
    expect(res.error?.code).toBe('E_SESSION_CONFLICT');
    expect(await resolveBoundSessionId(root)).toBeNull();
  });
});

it('T15876: tells a chain without a harness from one it cannot read', async () => {
  const { harnessAbove } = await import('../terminal-identity.js');
  const chain = (rows: Record<number, [ppid: number, args: string]>) => (pid: number) => {
    const row = rows[pid];
    if (!row) return null;
    const [ppid, args] = row;
    return { entry: { pid, ppid, startedAt: 'Thu Jan 1 00:00:00 1970', command: 'x' }, args };
  };
  const job = { 30: [20, 'sh job.sh'], 20: [1, '/usr/sbin/cron'] } as const;
  expect(harnessAbove(30, chain({ ...job }))).toBe('none');
  expect(harnessAbove(30, chain({ 30: [20, 'sh job.sh'], 20: [10, 'node app.js'] }))).toBe(
    'unread',
  );
  // Above a host the ordinary walk stops at.
  expect(
    harnessAbove(30, chain({ 30: [20, 'sh -c x'], 20: [10, 'node app.js'], 10: [1, 'claude'] })),
  ).toBe('harness');
  // Not allowed to start `ps`: this host tells no caller apart, which is no failed read.
  for (const code of ['EPERM', 'EACCES', 'ENOENT']) {
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(`spawnSync ps ${code}`), { code });
    });
    expect(harnessAbove(30, () => null)).toBe('no-ps');
  }
});

describe('CI and ssh env keys (T12864)', () => {
  it('GitHub Actions: one key per run attempt and job; steps of one job share it', () => {
    const job = { GITHUB_RUN_ID: '9001', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'test' };
    const key = resolveTerminalKeys({ env: job })[0];
    expect(key).toEqual({
      key: 'env:GITHUB_RUN_ID=1|test|9001',
      source: 'GITHUB_RUN_ID',
      kind: 'terminal',
    });
    expect(resolveTerminalKeys({ env: { ...job, GITHUB_JOB: 'lint' } })[0]?.key).not.toBe(key?.key);
    expect(resolveTerminalKeys({ env: { ...job, GITHUB_RUN_ATTEMPT: '2' } })[0]?.key).not.toBe(
      key?.key,
    );
  });

  it('GitLab CI: one key per job', () => {
    expect(resolveTerminalKeys({ env: { CI_JOB_ID: '77' } })[0]?.key).toBe('env:CI_JOB_ID=77');
  });

  it('ssh: a login with a tty is keyed by connection + tty; a one-shot command without a tty is not', () => {
    const login = { SSH_CONNECTION: '10.0.0.2 51234 10.0.0.9 22', SSH_TTY: '/dev/pts/3' };
    expect(resolveTerminalKeys({ env: login })[0]?.key).toBe(
      'env:SSH_TTY=10.0.0.2 51234 10.0.0.9 22|/dev/pts/3',
    );
    const lookup = vi.fn(() => null);
    expect(
      resolveTerminalKeys({
        env: { SSH_CONNECTION: login.SSH_CONNECTION },
        ppid: 5,
        lookupProcess: lookup,
      }),
    ).toEqual([]);
    expect(lookup).toHaveBeenCalled();
  });
});
