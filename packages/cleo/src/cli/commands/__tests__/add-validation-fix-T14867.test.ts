/**
 * T14867 AC3: every refused `cleo add` validation puts a runnable retry of the
 * caller's own command in the JSON envelope's `error.fix`, with the refused
 * flag corrected (closest valid value for enums), instead of prose or a
 * `<placeholder>` template.
 *
 * @task T14867
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
  error: { fix?: string; retryable?: boolean };
}

async function refuse(rawArgs: string[]): Promise<ErrorEnvelope> {
  await expect(runCommand(addCommand, { rawArgs })).rejects.toThrow(/process\.exit/);
  const env = JSON.parse(
    stdout.find((line) => line.includes('"success":false')) ?? '{}',
  ) as ErrorEnvelope;
  stdout = [];
  return env;
}

/** Run the printed fix exactly as given: no word is filled in or changed. */
async function runFix(fix: string | undefined): Promise<void> {
  const words = shellWords(fix ?? '');
  expect(words.slice(0, 2)).toEqual(['cleo', 'add']);
  await runCommand(addCommand, { rawArgs: words.slice(2) });
}

describe('cleo add validation refusal fix is runnable (T14867 AC3)', () => {
  it('an invalid status retries with the closest valid status, and the retry runs', async () => {
    const env1 = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--status',
      'activ',
      '--acceptance',
      'a|b|c',
    ]);
    expect(env1.error.retryable).toBe(false);
    expect(env1.error.fix).toMatch(/^cleo add /);
    expect(env1.error.fix).toContain('--status active');
    await runFix(env1.error.fix);
    expect((await env.accessor.queryTasks({})).tasks.map((t) => t.title)).toEqual(['Ship the fix']);
  });

  it('an invalid priority retries with a valid priority', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--priority',
      'hgih',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.fix).toMatch(/^cleo add /);
    expect(e.error.fix).not.toContain('--priority hgih');
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('an invalid type retries with the closest valid type', async () => {
    const e = await refuse(['--title', 'Ship the fix', '--type', 'tak', '--acceptance', 'a|b|c']);
    expect(e.error.fix).toMatch(/^cleo add /);
    expect(e.error.fix).toContain('--type task');
  });

  it('a too-long title retries with the title shortened to 200 characters', async () => {
    const e = await refuse(['--title', 'x'.repeat(230), '--type', 'saga', '--acceptance', 'a|b|c']);
    expect(e.error.fix).toMatch(/^cleo add /);
    await runFix(e.error.fix);
    const created = (await env.accessor.queryTasks({})).tasks;
    expect(created).toHaveLength(1);
    expect(created[0]?.title.length).toBeLessThanOrEqual(200);
  });

  it('a description equal to the title retries without the copied description', async () => {
    const e = await refuse([
      '--title',
      'Same text',
      '--type',
      'saga',
      '--description',
      'Same text',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.retryable).toBe(false);
    expect(e.error.fix).toMatch(/^cleo add /);
    expect(e.error.fix).not.toContain('--description');
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('an invalid size retries with a valid size', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--size',
      'larg',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.fix).toMatch(/^cleo add /);
    expect(e.error.fix).not.toContain('--size larg ');
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('several issues at once get ONE command that repairs them all, and it runs', async () => {
    const e = await refuse([
      '--title',
      'Two problems',
      '--type',
      'saga',
      '--size',
      'larg',
      '--description',
      'Two problems',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.retryable).toBe(false);
    expect(e.error.fix).toMatch(/^cleo add /);
    expect(e.error.fix).not.toContain('\n');
    expect(e.error.fix).toContain('--size large');
    expect(e.error.fix).not.toContain('--description');
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('too few acceptance criteria give fix null, never a placeholder that runs', async () => {
    // Acceptance enforcement is off under vitest unless the project config sets it.
    const configPath = join(env.cleoDir, 'config.json');
    const config = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>)
      : {};
    writeFileSync(
      configPath,
      JSON.stringify({ ...config, enforcement: { acceptance: { mode: 'block' } } }),
    );
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--acceptance',
      'only one',
    ]);
    expect(e.error.retryable).toBe(false);
    expect(e.error.fix).toBeNull();
    expect(JSON.stringify(e)).not.toContain('<criterion');
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(0);
  });

  it('an unknown phase retries creating it with --add-phase, and the retry runs', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--phase',
      'build-out',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.fix).toMatch(/^cleo add .*--phase build-out.*--add-phase$/);
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('a --parent that is not a task id gives the exact lookup command', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'task',
      '--parent',
      'login epic',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.retryable).toBe(false);
    expect(e.error.fix).toBe("cleo find 'login epic'");
  });

  it('a --depends entry that is not a task id gives the exact lookup command', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--depends',
      'auth-work',
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.fix).toBe('cleo find auth-work');
  });

  it('an over-long description retries cut to the 64 KiB limit, and the retry runs', async () => {
    const e = await refuse([
      '--title',
      'Ship the fix',
      '--type',
      'saga',
      '--description',
      'd'.repeat(70 * 1024),
      '--acceptance',
      'a|b|c',
    ]);
    expect(e.error.fix).toMatch(/^cleo add /);
    const words = shellWords(e.error.fix ?? '');
    expect(words[words.indexOf('--description') + 1]).toHaveLength(64 * 1024);
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks).toHaveLength(1);
  });

  it('a refused dry run keeps --dry-run, --relates and --auto-decompose, and its fix writes nothing', async () => {
    await runCommand(addCommand, {
      rawArgs: ['--title', 'Existing work', '--type', 'saga', '--acceptance', 'a|b|c'],
    });
    stdout = [];
    const [existing] = (await env.accessor.queryTasks({})).tasks;
    const e = await refuse([
      '--title',
      'Preview only',
      '--type',
      'saga',
      '--status',
      'activ',
      '--acceptance',
      'a|b|c',
      '--relates',
      `${existing?.id}:blocks`,
      '--auto-decompose',
      '--dry-run',
    ]);
    expect(e.error.fix).toContain('--status active');
    expect(e.error.fix).toContain(`--relates ${existing?.id}:blocks`);
    expect(e.error.fix).toContain('--auto-decompose');
    expect(e.error.fix).toContain('--dry-run');
    await runFix(e.error.fix);
    expect((await env.accessor.queryTasks({})).tasks.map((t) => t.title)).toEqual([
      'Existing work',
    ]);
  });

  // T16627 AC2: such a waiver is dropped with a warning, so there is nothing to retry.
  it('a waiver without --priority critical creates the task at the first try', async () => {
    await runCommand(addCommand, {
      rawArgs: [
        '--title',
        'Plain work',
        '--type',
        'saga',
        '--depends-waiver',
        'independent',
        '--acceptance',
        'a|b|c',
      ],
    });
    expect((await env.accessor.queryTasks({})).tasks.map((t) => t.title)).toEqual(['Plain work']);
  });
});
