/**
 * Session identity through the INSTALLED launcher (T15661, T15662).
 *
 * `bin/launcher.sh` stays the parent of the CLI, and CLEO took that one-command
 * shell for the calling agent: a live Kimi lead's claims could be adopted and
 * its session ended, and a dead lead could never be proven dead. A run of
 * `node bin/cleo.js` never shows it, so every call here execs an installed copy
 * of the BUILT CLI (`dist/cli/index.js`) from a stand-in harness: a long-lived
 * process with the harness's name that runs each command in a fresh `bash -c`.
 *
 * @task T15661
 * @task T15662
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { installLauncher } from '../../../bin/install-launcher.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const runnable =
  process.platform !== 'win32' && existsSync(join(PKG_ROOT, 'dist', 'cli', 'index.js'));

/** Runs one JSON-encoded shell command per stdin line and answers with its stdout. */
const HARNESS_SOURCE = `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { cmd, env } = JSON.parse(line);
  const r = require('node:child_process').spawnSync('/bin/bash', ['-c', cmd + '; exit $?'], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  });
  process.stdout.write(JSON.stringify(r.stdout + (r.stdout ? '' : r.stderr)) + '\\n');
});
`;

/** The envelope fields these tests read. */
interface Envelope {
  success: boolean;
  data?: {
    sessionId?: string;
    created?: string[];
    saga?: { id?: string };
    adopted?: string[];
    claim?: { sessionId?: string };
  };
}

/** One stand-in harness process. */
interface Harness {
  /** Run `cleo <args>` as this harness's tool call. */
  cleo(args: string, env?: Record<string, string>): Promise<Envelope>;
  /** SIGKILL the harness and wait until it is gone. */
  kill(): Promise<void>;
}

let sandbox: string;
let project: string;
let bin: string;
let epic: string;
let leads = 0;
let env: NodeJS.ProcessEnv;
const running = new Set<ChildProcess>();

/** Start a harness whose command line reads `<name> … <args>`. */
function harness(
  name: string,
  harnessEnv: Record<string, string> = {},
  args: string[] = [],
): Harness {
  const child = spawn(process.execPath, [join(sandbox, 'harness.cjs'), ...args], {
    argv0: name,
    cwd: project,
    env: { ...env, ...harnessEnv },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  running.add(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async cleo(cleoArgs, callEnv = {}) {
      child.stdin.write(`${JSON.stringify({ cmd: `'${bin}' ${cleoArgs}`, env: callEnv })}\n`);
      const output: string = JSON.parse((await lines.next()).value);
      try {
        return JSON.parse(output.trim().split('\n').pop() ?? '');
      } catch {
        throw new Error(`cleo ${cleoArgs} printed no envelope: ${output}`);
      }
    },
    async kill() {
      const gone = once(child, 'close');
      child.kill('SIGKILL');
      await gone;
      running.delete(child);
    },
  };
}

/** Start a session as `agent` and claim a new task in the NEXT command. */
async function lead(
  agent: Harness,
  callEnv: Record<string, string> = {},
): Promise<{ session: string; task: string }> {
  const session = (await agent.cleo('session start --scope global --name lead', callEnv)).data
    ?.sessionId;
  leads += 1;
  const added = await agent.cleo(
    `add "Lead task ${leads}" --type task --parent ${epic} --description "Work of lead ${leads}" --acceptance "it works"`,
    callEnv,
  );
  const task = added.data?.created?.[0];
  if (!session || !task) throw new Error(`lead setup failed: ${JSON.stringify(added)}`);
  expect((await agent.cleo(`claim ${task}`, callEnv)).data?.claim?.sessionId).toBe(session);
  return { session, task };
}

describe.runIf(runnable)('session identity through the installed launcher', () => {
  beforeAll(async () => {
    sandbox = mkdtempSync(join(tmpdir(), 'cleo-t15661-'));
    project = join(sandbox, 'project');
    const pkg = join(sandbox, 'node_modules', '@cleocode', 'cleo');
    for (const dir of [project, join(sandbox, 'home'), join(pkg, 'bin')]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const f of readdirSync(join(PKG_ROOT, 'bin'), { withFileTypes: true })) {
      if (f.isFile()) copyFileSync(join(PKG_ROOT, 'bin', f.name), join(pkg, 'bin', f.name));
    }
    copyFileSync(join(PKG_ROOT, 'package.json'), join(pkg, 'package.json'));
    writeFileSync(join(sandbox, 'harness.cjs'), HARNESS_SOURCE);
    symlinkSync(join(PKG_ROOT, 'dist'), join(pkg, 'dist'));
    expect(installLauncher(pkg)).toMatchObject({ installed: true });
    bin = join(pkg, 'bin', 'cleo.js');
    // Built from nothing: no session, pane, tab or CI key of the test runner's leaks in.
    env = {
      PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
      HOME: join(sandbox, 'home'),
      TMPDIR: sandbox,
      CLEO_HOME: join(sandbox, 'home', '.cleo'),
      XDG_DATA_HOME: join(sandbox, 'home', 'data'),
      XDG_CONFIG_HOME: join(sandbox, 'home', 'config'),
      XDG_STATE_HOME: join(sandbox, 'home', 'state'),
      CLEO_WARM: '0',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_STEWARD_UNIT_DISABLE: '1',
      // A build in a git worktree may create only this throwaway store (T12687).
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    };
    spawnSync('git', ['init', '-q', '.'], { cwd: project });
    const setup = harness('kimi-code');
    expect((await setup.cleo('init --quiet')).success).toBe(true);
    const acceptance = '--acceptance "one|two|three|four|five"';
    const saga = await setup.cleo(
      `saga create --title "Saga" --description "Root of the test tasks" ${acceptance}`,
    );
    const parent = saga.data?.created?.[0] ?? saga.data?.saga?.id;
    const added = await setup.cleo(
      `add "Epic" --type epic --parent ${parent} --description "Parent of the lead tasks" ${acceptance}`,
    );
    epic = added.data?.created?.[0] ?? '';
    expect(epic, JSON.stringify(added)).not.toBe('');
    await setup.kill();
  }, 120_000);

  afterEach(() => {
    for (const child of running) child.kill('SIGKILL');
    running.clear();
  });

  afterAll(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  it('a live Kimi lead keeps one session and cannot be adopted', async () => {
    const kimi = harness('kimi-code');
    const { session, task } = await lead(kimi);
    const thief = harness('codex', { CODEX_THREAD_ID: 'thief' });
    const adopt = await thief.cleo(`claim adopt ${session}`);
    expect(adopt.data?.adopted ?? []).toEqual([]);
    // Still the same session, and still the holder.
    const again = await kimi.cleo(`claim ${task}`);
    expect(again.data?.claim?.sessionId).toBe(session);
  }, 120_000);

  it.each([
    ['kimi-code', {}],
    ['claude', { CLAUDE_CODE_SESSION_ID: 'claude-1' }],
    ['codex', { CODEX_THREAD_ID: 'codex-1' }],
    ['agy', { ANTIGRAVITY_CONVERSATION_ID: 'agy-1' }],
    ['opencode', { OPENCODE_SESSION_ID: 'ses_oc1' }],
  ])(
    'a dead %s lead is provably dead and adoptable',
    async (name, harnessEnv) => {
      const dying = harness(name, harnessEnv);
      const { session, task } = await lead(dying);
      await dying.kill();
      const successor = harness('codex', { CODEX_THREAD_ID: `successor-of-${name}` });
      const adopt = await successor.cleo(`claim adopt ${session}`);
      expect(adopt.data?.adopted, JSON.stringify(adopt)).toEqual([task]);
    },
    120_000,
  );

  it('two agents on one OpenCode server are never judged by each other', async () => {
    const server = harness('opencode', {}, ['serve', '--service']);
    const a = await lead(server, { OPENCODE_SESSION_ID: 'ses_a' });
    const b = await lead(server, { OPENCODE_SESSION_ID: 'ses_b' });
    expect(b.session).not.toBe(a.session);
    const other = harness('codex', { CODEX_THREAD_ID: 'other' });
    for (const { session } of [a, b]) {
      const adopt = await other.cleo(`claim adopt ${session}`);
      expect(adopt.data?.adopted ?? []).toEqual([]);
    }
    // Ending A leaves B's session and claim alone.
    expect(
      (await server.cleo('session end --note "done"', { OPENCODE_SESSION_ID: 'ses_a' })).success,
    ).toBe(true);
    const again = await server.cleo(`claim ${b.task}`, { OPENCODE_SESSION_ID: 'ses_b' });
    expect(again.data?.claim?.sessionId).toBe(b.session);
  }, 120_000);
});
