/**
 * Session and agent identity from the caller's linked git worktree (T14869).
 *
 * Proves:
 *  1. `resolveTerminalKeys` adds a `worktree:<realpath root>` key only inside a
 *     LINKED worktree (also from a subdirectory), never in a primary checkout
 *     or a submodule, and orders it after an agent key, before the provider key.
 *  2. `session start` in a worktree binds it; later calls from the worktree or
 *     a subdirectory, with no CLEO_SESSION_ID / CLEO_AGENT_ID, resolve that
 *     session, and a claim resolves its agent handle (AC1).
 *  3. Agent-tool teammates sharing one provider id, each in its own worktree,
 *     resolve their own sessions with no E_SESSION_AMBIGUOUS; the lead keeps
 *     its provider binding; explicit env still wins (AC2).
 *  4. An ended session is never resolved through a worktree binding.
 *  5. A CLEO spawn seeds the binding; a claim under CLEO_SESSION_ID binds a
 *     free worktree.
 *
 * @task T14869
 */

import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// session start refreshes GLOBAL provider instruction files; never touch the
// developer's real files from a test.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import { sessionEnd, sessionStart, sessionStatus } from '../../session/engine-ops.js';
import {
  bindWorktreeToSession,
  endSession,
  ensureAgentSession,
  resolveBoundSession,
} from '../../store/session-store.js';
import { resolveClaimant } from '../../task-work/claims.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../session-id.js';
import {
  resolveTerminalKeys,
  setCallerDirectory,
  TERMINAL_KEY_SOURCES,
  worktreeKeyFor,
} from '../terminal-identity.js';

/** Every env var the resolvers read — cleared so the host terminal cannot leak in. */
const IDENTITY_ENV_VARS: readonly string[] = [
  ...SESSION_ENV_KEY_PRECEDENCE,
  'CLEO_AGENT_ID',
  ...TERMINAL_KEY_SOURCES.flatMap((s) => [
    s.envVar,
    ...(s.qualifierEnvVar ? [s.qualifierEnvVar] : []),
    ...(s.extraQualifierEnvVars ?? []),
  ]),
];

function clearIdentityEnv(): void {
  for (const name of IDENTITY_ENV_VARS) vi.stubEnv(name, undefined);
}

/** Run `fn` from directory `dir` with `vars` as the only identity env. */
async function inCaller<T>(
  dir: string | null,
  vars: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  clearIdentityEnv();
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  setCallerDirectory(dir);
  try {
    return await fn();
  } finally {
    setCallerDirectory(null);
    clearIdentityEnv();
  }
}

/** Fake a linked worktree: a `.git` FILE naming `<common>/worktrees/<name>`. */
function makeLinkedWorktree(base: string, name: string): string {
  const dir = join(base, name);
  mkdirSync(join(dir, 'packages', 'core'), { recursive: true });
  writeFileSync(join(dir, '.git'), `gitdir: ${join(base, 'main', '.git', 'worktrees', name)}\n`);
  return realpathSync(dir);
}

let base: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'cleo-wt-identity-'));
  mkdirSync(join(base, 'main', '.git'), { recursive: true });
  mkdirSync(join(base, 'main', 'src'), { recursive: true });
});

afterEach(async () => {
  setCallerDirectory(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true }).catch(() => {});
});

describe('worktree identity key (T14869)', () => {
  it('names a linked worktree root, from the root and from a subdirectory', () => {
    const wt = makeLinkedWorktree(base, 'wt-a');
    const expected = { key: `worktree:${wt}`, source: 'cwd', kind: 'worktree' };
    expect(worktreeKeyFor(wt)).toEqual(expected);
    expect(worktreeKeyFor(join(wt, 'packages', 'core'))).toEqual(expected);
  });

  it('never names a primary checkout or a submodule', () => {
    expect(worktreeKeyFor(join(base, 'main'))).toBeNull();
    expect(worktreeKeyFor(join(base, 'main', 'src'))).toBeNull();
    const sub = join(base, 'main', 'vendor', 'lib');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, '.git'), `gitdir: ${join(base, 'main', '.git', 'modules', 'lib')}\n`);
    expect(worktreeKeyFor(sub)).toBeNull();
  });

  it('sits after an agent key and before the shared provider key', () => {
    const wt = makeLinkedWorktree(base, 'wt-a');
    const noWalk = { ppid: 50, lookupProcess: () => null, lookupArgs: () => null };
    const plain = resolveTerminalKeys({
      ...noWalk,
      env: { CLAUDE_CODE_SESSION_ID: 'lead', TERM_SESSION_ID: 'tab' },
      cwd: wt,
    });
    expect(plain.map((k) => k.kind)).toEqual(['worktree', 'provider', 'terminal']);
    const named = resolveTerminalKeys({
      ...noWalk,
      env: { CLAUDE_CODE_SESSION_ID: 'lead', CLEO_AGENT_ID: 'w1' },
      cwd: wt,
    });
    expect(named.map((k) => k.kind)).toEqual(['agent', 'worktree', 'provider']);
  });

  it('comes only from an explicit cwd or the registered caller directory', () => {
    const wt = makeLinkedWorktree(base, 'wt-a');
    const noWalk = { ppid: 50, lookupProcess: () => null, lookupArgs: () => null };
    const env = { TERM_SESSION_ID: 'tab' };
    expect(resolveTerminalKeys({ ...noWalk, env }).map((k) => k.kind)).toEqual(['terminal']);
    setCallerDirectory(join(wt, 'packages'));
    expect(resolveTerminalKeys({ ...noWalk, env }).map((k) => k.kind)).toEqual([
      'worktree',
      'terminal',
    ]);
    expect(resolveTerminalKeys({ ...noWalk, env, cwd: null }).map((k) => k.kind)).toEqual([
      'terminal',
    ]);
  });
});

describe('worktree-bound session resolution (T14869)', () => {
  let project: string;
  let wtA: string;
  let wtB: string;

  beforeEach(async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    clearIdentityEnv();
    project = join(base, 'project');
    const cleoDir = join(project, '.cleo');
    await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false } },
        lifecycle: { mode: 'off' },
        verification: { enabled: false },
      }),
    );
    wtA = makeLinkedWorktree(base, 'wt-a');
    wtB = makeLinkedWorktree(base, 'wt-b');
  });

  afterEach(async () => {
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
  });

  const LEAD = { CLAUDE_CODE_SESSION_ID: 'claude-shared' };

  /** Start a session from `dir` with `vars`; returns its id and what it bound. */
  async function startFrom(
    dir: string | null,
    vars: Record<string, string>,
    name: string,
    agentHandle?: string,
  ): Promise<{ id: string; boundTo: readonly string[]; exportCommand?: string }> {
    return inCaller(dir, vars, async () => {
      const res = await sessionStart(project, {
        scope: 'global',
        name,
        ...(agentHandle ? { agentHandle } : {}),
      });
      expect(res.success, JSON.stringify(res.error)).toBe(true);
      const data = res.data!;
      return {
        id: data.id,
        boundTo: data.boundTo,
        ...(data.exportCommand ? { exportCommand: data.exportCommand } : {}),
      };
    });
  }

  const resolveFrom = (dir: string | null, vars: Record<string, string>) =>
    inCaller(dir, vars, async () => (await resolveBoundSession(project))?.session.id ?? null);

  it('T15876: a subagent’s start leaves its unnamed lead’s worktree binding alone', async () => {
    const lead = await startFrom(wtA, LEAD, 'lead', 'lead');
    // The hook exports a name of its own for a subagent's cleo command.
    const hook = { ...LEAD, CLEO_AGENT_ID: 'a1b2c3' };
    const worker = await startFrom(wtA, hook, 'worker', 'worker');
    expect(await resolveFrom(wtA, hook)).toBe(worker.id);
    expect(await resolveFrom(wtA, LEAD)).toBe(lead.id);
  });

  it('AC1: a session started in a worktree resolves from it and its subdirectories with no env', async () => {
    const started = await startFrom(wtA, {}, 'worker-a', 'worker-a');
    expect(started.boundTo[0]).toBe('worktree');
    // Bound: session start shows the binding, not an export command.
    expect(started.exportCommand).toBeUndefined();

    expect(await resolveFrom(wtA, {})).toBe(started.id);
    expect(await resolveFrom(join(wtA, 'packages', 'core'), {})).toBe(started.id);
    // Another directory is not that worktree.
    expect(await resolveFrom(wtB, {})).not.toBe(started.id);

    const claimant = await inCaller(join(wtA, 'packages'), {}, () => resolveClaimant(project));
    expect(claimant).toEqual({ sessionId: started.id, agentId: 'worker-a' });
  });

  it('AC2: teammates sharing one provider id each resolve their own worktree session', async () => {
    const lead = await startFrom(join(base, 'main'), LEAD, 'lead');
    const a = await startFrom(wtA, LEAD, 'teammate-a');
    const b = await startFrom(wtB, LEAD, 'teammate-b');
    expect(new Set([lead.id, a.id, b.id]).size).toBe(3);

    expect(await resolveFrom(wtA, LEAD)).toBe(a.id);
    expect(await resolveFrom(join(wtB, 'packages'), LEAD)).toBe(b.id);
    expect(await resolveFrom(wtA, { CLAUDE_CODE_SESSION_ID: 'other' })).toBeNull();
    // The teammates never moved the shared provider key off the lead.
    expect(await resolveFrom(join(base, 'main'), LEAD)).toBe(lead.id);

    // Explicit env still wins over the worktree.
    expect(await resolveFrom(wtA, { ...LEAD, CLEO_SESSION_ID: b.id })).toBe(b.id);
  });

  it('T15876: an idle teammate keeps its own worktree session under a shared conversation', async () => {
    await startFrom(null, LEAD, 'lead');
    const worker = await startFrom(wtA, LEAD, 'worker');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      expect(await resolveFrom(wtA, LEAD)).toBe(worker.id);
      expect(await resolveFrom(wtA, { CLAUDE_CODE_SESSION_ID: 'other' })).toBeNull();
      expect(await resolveFrom(wtA, {})).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('T15876: a worktree cannot override a different conversation', async () => {
    const a = await startFrom(null, LEAD, 'a', 'agent-a');
    const b = await startFrom(wtA, { CLAUDE_CODE_SESSION_ID: 'b' }, 'b', 'agent-b');
    expect(await resolveFrom(wtA, LEAD)).toBe(a.id);
    expect(await resolveFrom(wtA, { CLAUDE_CODE_SESSION_ID: 'c' })).toBeNull();
    expect(await inCaller(wtA, {}, () => sessionStatus(project))).toMatchObject({
      data: { bindingSource: 'worktree', session: { id: b.id } },
    });
  });

  it('an ended session is never resolved through its worktree binding', async () => {
    const started = await startFrom(wtA, {}, 'worker-a', 'worker-a');
    // A stale row (ended outside `session end`) is ignored...
    await endSession(started.id, 'test', project);
    expect(await resolveFrom(wtA, {})).toBeNull();

    // ...and `session end` drops the row.
    const again = await startFrom(wtA, {}, 'worker-a2', 'worker-a2');
    expect(await resolveFrom(wtA, {})).toBe(again.id);
    const ended = await inCaller(wtA, {}, () => sessionEnd(project));
    expect(ended.success, JSON.stringify(ended.error)).toBe(true);
    expect(await resolveFrom(wtA, {})).toBeNull();
  });

  it('a CLEO spawn seeds the worktree binding before the worker runs anything', async () => {
    const worker = await startFrom(null, {}, 'spawned', 'spawned-worker');
    expect(await bindWorktreeToSession(join(base, 'main'), worker.id, project)).toBe(false);
    expect(await bindWorktreeToSession(wtB, worker.id, project)).toBe(true);
    expect(await resolveFrom(join(wtB, 'packages', 'core'), LEAD)).toBe(worker.id);
    const claimant = await inCaller(wtB, {}, () => resolveClaimant(project));
    expect(claimant.agentId).toBe('spawned-worker');
  });

  it('a claim made under CLEO_SESSION_ID teaches a free worktree its session', async () => {
    const worker = await startFrom(null, {}, 'env-worker', 'env-worker');
    const claimant = await inCaller(wtA, { CLEO_SESSION_ID: worker.id }, () =>
      resolveClaimant(project),
    );
    expect(claimant.sessionId).toBe(worker.id);
    expect(await resolveFrom(wtA, {})).toBe(worker.id);
  });

  it('AC2: no E_SESSION_AMBIGUOUS for an unnamed teammate in its own bound worktree', async () => {
    // The teammate's session (started outside any harness) creates the store.
    const worker = await startFrom(null, {}, 'teammate', 'teammate');
    // Two named agents live under one harness id, and the plain id names no
    // session: an unnamed caller there is ambiguous...
    for (const agent of ['named-1', 'named-2']) {
      const env = { ...LEAD, CLEO_AGENT_ID: agent };
      await inCaller(null, env, () => ensureAgentSession(project, undefined, env));
    }
    await expect(
      inCaller(null, LEAD, () => ensureAgentSession(project, undefined, LEAD)),
    ).rejects.toMatchObject({ code: ExitCode.SESSION_AMBIGUOUS });
    // ...unless its worktree names its session.
    expect(await bindWorktreeToSession(wtA, worker.id, project)).toBe(true);
    expect(
      await inCaller(wtA, LEAD, () => ensureAgentSession(project, undefined, LEAD)),
    ).toBeNull();
    expect(await resolveFrom(wtA, LEAD)).toBe(worker.id);
  });
});
