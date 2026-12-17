/**
 * The unbound-session warning, through the real CLI process (T14890, nit 1 of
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
function cliMerged(args: string): { merged: string; status: number | null } {
  // T14996: implicit session start is off, so the unbound path this test covers is reached.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLEO_ROOT: root,
    CLEO_DIR: join(root, '.cleo'),
    CLEO_IMPLICIT_SESSION: '0',
  };
  for (const key of SESSION_ENV) delete env[key];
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

  it('cleo add 2>&1 | jq: the whole merged stream is one envelope carrying W_SESSION_UNBOUND', () => {
    const { merged } = cliMerged('add --type saga --title "unbound spawn check"' + ACC);
    const envelope = JSON.parse(merged.trim()) as {
      success: boolean;
      meta: { warnings?: { code: string }[] };
    };
    expect(envelope.success, merged).toBe(true);
    expect(envelope.meta.warnings?.map((w) => w.code)).toContain('W_SESSION_UNBOUND');
  });

  it('--human prints the one stderr line, and --human --quiet prints none', () => {
    const loud = cliMerged('add --type saga --title "unbound human" --human' + ACC);
    expect(loud.merged).toContain('warning: no session is bound to this terminal');
    const quiet = cliMerged('add --type saga --title "unbound human quiet" --human --quiet' + ACC);
    expect(quiet.merged).not.toContain('no session is bound');
  });
});
