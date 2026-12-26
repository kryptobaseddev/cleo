/**
 * T14870: a refused `cleo add` puts the caller's own command, with the missing
 * flag added, in the JSON envelope's `error.fix`, and that command runs.
 *
 * @task T14870
 */
import { spawnSync } from 'node:child_process';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTestDb,
  type TestDbEnv,
} from '../../../../../core/src/store/__tests__/test-db-helper.js';
import { resetCliDispatcher } from '../../../dispatch/adapters/cli.js';
import { addCommand } from '../add.js';

vi.mock('../../renderers/index.js', async (original) => ({
  ...(await original<typeof import('../../renderers/index.js')>()),
  cliOutput: vi.fn(),
  humanInfo: vi.fn(),
  humanWarn: vi.fn(),
}));

let env: TestDbEnv;
let stdout: string[];
beforeEach(async () => {
  env = await createTestDb();
  vi.stubEnv('CLEO_DIR', env.cleoDir);
  vi.stubEnv('CLEO_PROJECT_ROOT', env.tempDir);
  vi.stubEnv('CLEO_ROOT', env.tempDir);
  vi.stubEnv('CLEO_IDENTITY_SEED', 'ab'.repeat(32));
  vi.stubEnv('CLEO_SESSION_GRADE', 'true');
  resetCliDispatcher();
  stdout = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });
});
afterEach(async () => {
  resetCliDispatcher();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

/** Split a printed command into argv words the way a POSIX shell does. */
function shellWords(command: string): string[] {
  const out = spawnSync('sh', ['-c', 'eval "set -- $1"; printf "%s\\0" "$@"', 'sh', command], {
    encoding: 'utf8',
  });
  return out.stdout.split('\0').slice(0, -1);
}

interface ErrorEnvelope {
  success: false;
  error: { fix?: string | null; alternatives?: Array<{ command: string }> };
}

describe('cleo add refusal envelope fix (T14870)', () => {
  it('a critical add without dependencies gets its own command back, and the waiver variant runs', async () => {
    const title = "Restore the owner's backups";
    const rawArgs = [
      '--title',
      title,
      '--description',
      'Recover lost data',
      '--type',
      'saga',
      '--priority',
      'critical',
    ];
    await expect(runCommand(addCommand, { rawArgs })).rejects.toThrow('process.exit(6)');

    const envelope = JSON.parse(
      stdout.find((line) => line.includes('"success":false')) ?? '{}',
    ) as ErrorEnvelope;
    const base =
      `cleo add --title 'Restore the owner'\\''s backups' --type saga --priority critical ` +
      `--description 'Recover lost data'`;
    // T14867: only the caller knows what it waits on, so the fix is null and
    // the alternatives carry both commands to complete.
    expect(envelope.error.fix).toBeNull();
    expect(envelope.error.alternatives?.[0]?.command).toBe(
      `${base} --depends '<T### this waits on>'`,
    );
    const waiver = envelope.error.alternatives?.[1]?.command;
    expect(waiver).toBe(`${base} --depends-waiver '<why it waits on nothing>'`);

    // The printed command is runnable: shell-split it, fill the placeholder, run it.
    const words = shellWords(waiver ?? '');
    expect(words.slice(0, 4)).toEqual(['cleo', 'add', '--title', title]);
    const retry = words
      .slice(2)
      .map((w) => (w === '<why it waits on nothing>' ? 'Independent recovery' : w));
    await runCommand(addCommand, { rawArgs: retry });
    const created = (await env.accessor.queryTasks({})).tasks;
    expect(created.map((t) => t.title)).toEqual([title]);
  });
});
