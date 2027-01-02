/**
 * The unbound-session refusal, through the real CLI process (T14890, nit 1 of
 * AgentMBX Dev's review of #3129). unbound-warning-envelope.test.ts calls
 * warnUnboundMutation and cliOutput in-process; the AC is about what a pipe
 * sees, so this spawns the built CLI with stderr merged into stdout (2>&1) and
 * JSON.parses the whole stream.
 *
 * Skipped when dist/ is not built (same pattern as docs-error-envelopes.test.ts).
 *
 * @task T14890
 * @task T14866
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Session } from '@cleocode/contracts';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CLI_DIST = resolve(PKG_ROOT, 'dist', 'cli', 'index.js');
const CLI_DIST_AVAILABLE = existsSync(CLI_DIST);

const OTHER = 'ses_20261213000009_cccccc';
const SESSION_ENV = [
  'CLEO_SESSION_ID',
  'CLEO_SESSION',
  'CLAUDE_SESSION_ID',
  'AIDER_SESSION_ID',
  'CLEO_AGENT_ID',
  'CLEO_SESSION_GRADE',
  'CLEO_SESSION_GRADE_ID',
];

let root: string;

/** Three acceptance criteria, which a medium-priority add requires. */
const ACC = ' --acceptance "a one" --acceptance "b two" --acceptance "c three"';

/** Run the CLI in the fixture project, with stderr and stdout merged as a pipe would see them. */
function cliMerged(
  args: string,
  own: NodeJS.ProcessEnv = {},
): { merged: string; status: number | null } {
  // A live peer makes an unbound write unsafe even when implicit start is disabled.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLEO_ROOT: root,
    CLEO_DIR: join(root, '.cleo'),
    CLEO_IMPLICIT_SESSION: '0',
  };
  for (const key of SESSION_ENV) delete env[key];
  Object.assign(env, { CLAUDE_CODE_SESSION_ID: 'unbound-spawn' }, own);
  const r = spawnSync('sh', ['-c', 'node ' + JSON.stringify(CLI_DIST) + ' ' + args + ' 2>&1'], {
    cwd: root,
    env,
    encoding: 'utf-8',
    timeout: 60000,
  });
  return { merged: r.stdout ?? '', status: r.status };
}

describe.skipIf(!CLI_DIST_AVAILABLE)('unbound warning through the real CLI (T14890)', () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-unbound-spawn-')));
    mkdirSync(join(root, '.cleo'));
    mkdirSync(join(root, '.git'));
    process.env['CLEO_ROOT'] = root;
    process.env['CLEO_DIR'] = join(root, '.cleo');
    const session: Session = {
      id: OTHER,
      name: 'someone-else',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
      agentHandle: 'agent-cccccc',
    };
    await (await getTaskAccessor(root)).upsertSingleSession(session);
    await awaitBackgroundOps();
    await closeAllDatabases();
  });

  afterAll(async () => {
    await closeAllDatabases();
    delete process.env['CLEO_ROOT'];
    delete process.env['CLEO_DIR'];
    rmSync(root, { recursive: true, force: true });
  });

  it('T15876: the merged stream is one refusal envelope when another agent is active', () => {
    const { merged, status } = cliMerged('add --type saga --title "unbound spawn check"' + ACC);
    expect(status).toBe(24);
    expect(JSON.parse(merged.trim())).toMatchObject({
      success: false,
      error: { codeName: 'E_SESSION_UNBOUND', fix: expect.stringContaining('cleo session start') },
    });
    expect(merged).not.toContain(OTHER);
  });

  it('T15876: the command the refusal prints works at once, and the write then succeeds', () => {
    const add = 'add --type saga --title "unbound remedy"' + ACC;
    const { fix } = (JSON.parse(cliMerged(add).merged.trim()) as { error: { fix: string } }).error;
    const agent = /'export CLEO_AGENT_ID=(\S+) && cleo session start --agent \1'/.exec(fix)?.[1];
    expect(agent, fix).toBeTruthy();
    const env = { CLEO_AGENT_ID: agent, CLAUDE_CODE_SESSION_ID: 'unbound-remedy' };
    const started = cliMerged(`session start --agent ${agent}`, env);
    expect(started.status, started.merged).toBe(0);
    const wrote = cliMerged(add, env);
    expect(wrote.status, wrote.merged).toBe(0);
  });

  it.each(['--human', '--human --quiet'])('prints the remedy even with %s', (args) => {
    const { merged, status } = cliMerged(`add --type saga --title "unbound human" ${args}` + ACC);
    expect(status).toBe(24);
    expect(merged).toContain('no session is bound');
    expect(merged).toContain('cleo session start');
  });
});
