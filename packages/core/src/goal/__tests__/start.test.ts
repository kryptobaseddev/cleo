/** Owner terminal admission and the open-goal JSON boundary (T15448). */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startGoal } from '../start.js';

const { ps, tty, binding } = vi.hoisted(() => ({ ps: vi.fn(), tty: vi.fn(), binding: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFileSync: ps,
}));
vi.mock('node:tty', async (original) => ({
  ...(await original<typeof import('node:tty')>()),
  isatty: tty,
}));
vi.mock('../../store/session-store.js', () => ({ resolveBoundSession: binding }));

const draft = readFileSync(
  new URL(
    '../contract/__tests__/fixtures/corpus/synthetic__autonomy-standard.goal.yaml',
    import.meta.url,
  ),
  'utf8',
);
const slug = 'checkout-latency';
const lock = createHash('sha256').update(draft).digest('hex');
const receipt = { ok: true, runId: 'r1', slug, harness: 'codex', lock };
const status = {
  slug,
  state: 'missing',
  status: 'draft',
  runId: null,
  lock: null,
  harness: null,
  turn: 0,
  lastTick: null,
  holds: [],
  updatedAt: null,
};

let root: string;
let path: string;
let trace: string;
let journal: string;

function runtime(start = `echo '${JSON.stringify(receipt)}'`, probe: object = status) {
  writeFileSync(
    join(root, 'cleo-goal'),
    `#!/bin/sh
echo "$*" >> trace
if [ "$1" = status ]; then echo '${JSON.stringify(probe)}'; exit 0; fi
${start}
`,
    { mode: 0o755 },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'goal-start-'));
  trace = join(root, 'trace');
  journal = join(root, '.cleo', 'audit', 'goal-start.jsonl');
  const dir = join(root, '.cleo', 'goals', slug);
  mkdirSync(dir, { recursive: true });
  path = join(dir, 'goal.yaml');
  writeFileSync(path, draft);
  runtime();
  for (const key of Object.keys(process.env)) {
    if (
      /^(CLEO_|ORCA|AGENT|WORKER|CLAUDE|CODEX|KIMI|OPENCODE|CURSOR|AIDER|GEMINI|HERMES)/i.test(key)
    )
      vi.stubEnv(key, undefined);
  }
  vi.stubEnv('PATH', root);
  tty.mockReturnValue(true);
  ps.mockImplementation((file: string, args: string[]) => {
    if (file !== '/bin/ps') throw new Error('unexpected executable');
    return args[2] === String(process.ppid)
      ? '42 /bin/zsh -zsh'
      : '1 /Applications/Terminal.app/Contents/MacOS/Terminal Terminal';
  });
  binding.mockResolvedValue({ via: 'terminal', session: { id: 'ses_owner' } });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    appendFileSync(trace, text);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('cleo goal start', () => {
  it('reviews the validated lock and command checks before starting in the bound session', async () => {
    expect(await startGoal(slug, root)).toEqual({
      success: true,
      data: { ...receipt, source: 'command', authority: 'guardrail' },
    });
    const log = readFileSync(trace, 'utf8');
    expect(log).toContain(`status --json ${slug}\nLaunch review — ${slug} @ ${lock}`);
    expect(log).toContain('Checkout p95 under 250ms');
    expect(log).toMatch(
      /npm run test:checkout[\s\S]*\nstart checkout-latency --session ses_owner --json\n$/,
    );
    expect(existsSync(journal)).toBe(false);
  });

  it('uses the legacy CLEO draft and a shell identity for an unbound owner', async () => {
    const legacy = join(root, '.opencode', 'goals', slug);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'goal.yaml'), draft);
    rmSync(path);
    binding.mockResolvedValue(null);
    expect((await startGoal(slug, root)).success).toBe(true);
    expect(readFileSync(trace, 'utf8')).toContain(`--session owner-shell-${process.ppid} --json`);
  });

  it.each([
    '',
    '../outside',
    '--force',
    'a'.repeat(65),
  ])('refuses slug %j before probing', async (invalid) => {
    expect(await startGoal(invalid, root)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(existsSync(trace)).toBe(false);
  });

  it('refuses a mismatched contract before probing', async () => {
    writeFileSync(path, draft.replace('id: checkout-latency', 'id: elsewhere'));
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('directory name') },
    });
    expect(existsSync(trace)).toBe(false);
  });

  it('refuses an older global-only status without ever trying start', async () => {
    runtime('exit 99', { schemaVersion: 1, goal: null });
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: { fix: expect.stringContaining('Upgrade open-goal') },
    });
    expect(readFileSync(trace, 'utf8')).toBe(`status --json ${slug}\n`);
  });

  it('keeps the runtime refusal code and reason', async () => {
    runtime(`echo '{"ok":false,"code":"E_GOAL_LIVE","reason":"Already running"}'; exit 1`);
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_LIVE',
        message: 'Already running',
        fix: expect.stringContaining('cleo goal close'),
      },
    });
  });

  it.each([
    'started!',
    JSON.stringify({ ...receipt, lock: 'wrong' }),
    `${JSON.stringify(receipt)}'; echo '${JSON.stringify(receipt)}`,
  ])('does not claim success on %s', async (line) => {
    runtime(`echo '${line}'`);
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_RUNTIME_FAILED' },
    });
  });
});

async function expectRefusal() {
  expect(await startGoal(slug, root)).toMatchObject({
    success: false,
    error: { code: 'E_GOAL_LINEAGE_REFUSED' },
  });
  expect(JSON.parse(readFileSync(journal, 'utf8'))).toMatchObject({
    type: 'lineage-refused',
    slug,
    source: 'command',
    authority: 'guardrail',
  });
  expect(existsSync(trace)).toBe(false);
}

describe('owner lineage', () => {
  it.each([
    'CLEO_SESSION_ID',
    'CLEO_AGENT_ROLE',
    'CLEO_PARENT_SESSION_ID',
    'ORCA_TERMINAL_ID',
    'WORKER_ID',
    'CLAUDE_CODE',
    'CLAUDECODE',
    'CODEX_THREAD_ID',
    'KIMI_CODE_HOME',
  ])('journals %s even with a terminal', async (key) => {
    vi.stubEnv(key, 'owner');
    await expectRefusal();
  });

  it('does not accept a PTY, scrubbed env or owner override under an agent grandparent', async () => {
    vi.stubEnv('CLEO_OWNER_OVERRIDE', '1');
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    ps.mockReturnValueOnce('42 /bin/zsh -zsh').mockReturnValueOnce(
      '21 /usr/bin/node node /bin/codex',
    );
    await expectRefusal();
  });

  it.each([
    '1 zsh -zsh',
    '1 zsh zsh -lc cmd',
    '1 orca orca',
    'unreadable',
  ])('fails closed on ancestry %s', async (row) => {
    ps.mockReturnValue(row);
    await expectRefusal();
  });

  it('refuses redirected stdin', async () => {
    tty.mockImplementation((fd: number) => fd !== 0);
    await expectRefusal();
  });

  it('refuses a worker recorded by CLEO even in a clean owner terminal', async () => {
    binding.mockResolvedValue({
      via: 'terminal',
      session: { id: 'child', spawnedBySessionId: 'parent' },
    });
    await expectRefusal();
  });

  it('refuses even when the journal is unsafe to append', async () => {
    tty.mockReturnValue(false);
    mkdirSync(join(root, '.cleo', 'audit'));
    symlinkSync(path, journal);
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('Could not append') },
    });
    expect(readFileSync(path, 'utf8')).toBe(draft);
    expect(existsSync(trace)).toBe(false);
  });
});
