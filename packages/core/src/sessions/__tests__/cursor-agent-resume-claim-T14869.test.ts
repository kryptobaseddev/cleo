/**
 * `cleo session resume <id>` then `cleo claim` from a Cursor / Grok Bot agent
 * shell (T14869). Reproduces the Mac mini failure of 2026-12-13: the desktop
 * helper runs every tool call in a fresh `zsh -c`, and it hosts many agents,
 * so the ancestor walk (correctly) never anchors on it. Before the fix the
 * resume bound nothing that outlived its own call and the next call's claim
 * was refused E_SESSION_UNBOUND. Each agent run exports its own
 * CURSOR_CONVERSATION_ID, which is now a provider key.
 *
 * Proves:
 *  1. Two tool calls of one agent share a key though their shells differ.
 *  2. Resume (of an active and of an ended session) binds that key, reports
 *     `boundTo: ['provider']` and no export command, and the NEXT call's
 *     claimant is the resumed session.
 *  3. Another agent under the same helper (other conversation id) does not
 *     resolve that session.
 *
 * @task T14869
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProcessAncestor,
  ResolveTerminalKeysOptions,
  TerminalKey,
} from '../terminal-identity.js';

const sim: {
  table: Record<number, ProcessAncestor & { args?: string }>;
  ppid: number;
  env: Record<string, string>;
} = { table: {}, ppid: 0, env: {} };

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
          cwd: null,
        },
      ),
  };
});

vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import { sessionEnd, sessionResume, sessionStart } from '../../session/engine-ops.js';
import { resolveClaimant } from '../../task-work/claims.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../session-id.js';
import { resolveTerminalKeys, TERMINAL_KEY_SOURCES } from '../terminal-identity.js';

const T = 'Sun Dec 13 18:00:00 2026';
const HELPER = 70;

function proc(pid: number, ppid: number, command: string, args?: string) {
  return { pid, ppid, startedAt: `${T} #${pid}`, command, ...(args ? { args } : {}) };
}

let nextPid = 1000;
/** One agent tool call: helper → fresh `zsh -c` → node (cleo), with `env` as its identity env. */
function call(env: Record<string, string>): void {
  const shell = nextPid++;
  const launcher = nextPid++;
  sim.table[shell] = proc(shell, HELPER, 'zsh', "/bin/zsh -c 'cleo claim T1'");
  sim.table[launcher] = proc(launcher, shell, 'node');
  sim.ppid = launcher;
  sim.env = env;
}

const AGENT_A = { CURSOR_CONVERSATION_ID: 'conv-agent-a' };
const AGENT_B = { CURSOR_CONVERSATION_ID: 'conv-agent-b' };

let root: string;

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  for (const s of TERMINAL_KEY_SOURCES) vi.stubEnv(s.envVar, undefined);
  for (const name of SESSION_ENV_KEY_PRECEDENCE) vi.stubEnv(name, undefined);
  sim.table = {
    1: proc(1, 0, 'launchd'),
    60: proc(60, 1, 'Grok Bot'),
    [HELPER]: proc(HELPER, 60, 'Grok Bot Helper'),
  };
  root = await mkdtemp(join(tmpdir(), 'cleo-t14869-cursor-'));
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

/** A session started from Keaton's own terminal tab, which the agent later resumes. */
async function startFromTab(name: string): Promise<string> {
  call({ TERM_SESSION_ID: `tab-${name}` });
  const res = await sessionStart(root, { scope: 'global', name, agentHandle: name });
  expect(res.success, JSON.stringify(res.error)).toBe(true);
  return res.data!.id;
}

describe('Cursor / Grok Bot agent: session resume then claim (T14869)', () => {
  it('two tool calls of one agent share a provider key though each runs in a new zsh -c', () => {
    call(AGENT_A);
    const first = resolveTerminalKeys();
    call(AGENT_A);
    const second = resolveTerminalKeys();
    expect(first[0]).toEqual({
      key: 'env:CURSOR_CONVERSATION_ID=conv-agent-a',
      source: 'CURSOR_CONVERSATION_ID',
      kind: 'provider',
    });
    expect(second[0]?.key).toBe(first[0]?.key);
  });

  it('resume of an active session binds the agent, and the next call claims under it', async () => {
    const id = await startFromTab('cleo-dev');

    call(AGENT_A);
    const resumed = await sessionResume(root, id);
    expect(resumed.success, JSON.stringify(resumed.error)).toBe(true);
    expect(resumed.data?.boundTo).toEqual(['provider']);
    expect(resumed.data?.exportCommand).toBeUndefined();

    // A fresh terminal: the next tool call, a new shell.
    call(AGENT_A);
    const claimant = await resolveClaimant(root);
    expect(claimant.sessionId).toBe(id);

    // Another agent under the same helper is not that session.
    call(AGENT_B);
    expect((await resolveClaimant(root).catch(() => ({ sessionId: null }))).sessionId).not.toBe(id);
  });

  it('resume of an ended session binds the agent too', async () => {
    const id = await startFromTab('ended-one');
    const ended = await sessionEnd(root, undefined, { sessionId: id });
    expect(ended.success, JSON.stringify(ended.error)).toBe(true);

    call(AGENT_A);
    const resumed = await sessionResume(root, id);
    expect(resumed.success, JSON.stringify(resumed.error)).toBe(true);
    expect(resumed.data?.boundTo).toEqual(['provider']);

    call(AGENT_A);
    expect((await resolveClaimant(root)).sessionId).toBe(id);
  });
});
