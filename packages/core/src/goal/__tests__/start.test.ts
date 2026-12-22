/** Who may start a goal, what is recorded, and the open-goal JSON boundary (T15448). */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { OWNER_SESSION_MARK } from '../../security/owner-override-auth.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { setSessionSpawnedBy } from '../../store/session-store.js';
import { getDb } from '../../store/sqlite.js';
import { sessions } from '../../store/tasks-schema.js';
import { startGoal } from '../start.js';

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
// open-goal 9059c64, src/cli/goal-state.ts.
const status = {
  schema: 'open-goal.status/v1',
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
const ORCHESTRATOR = 'ses_20261222000000_0c0001';
const LEAD = 'ses_20261222000000_1ead01';
const WORKER = 'ses_20261222000000_30cc01';
const ROOT = 'ses_20261222000000_c00701';
const owner = { sessionId: null, role: 'owner' };

let env: TestDbEnv;
let root: string;
let path: string;
let trace: string;
let journal: string;

function runtime(
  start = `echo '${JSON.stringify(receipt)}'`,
  probe = JSON.stringify(status),
  exit = 0,
) {
  writeFileSync(
    join(root, 'cleo-goal'),
    `#!/bin/sh
echo "$*" >> trace
if [ "$1" = status ]; then echo '${probe}'; exit ${exit}; fi
${start}
`,
    { mode: 0o755 },
  );
}

/** Seed an active session, optionally recorded as spawned by `spawner` for `taskId`. */
async function seed(id: string, spawner?: string, taskId?: string, extra: Partial<Session> = {}) {
  const at = new Date().toISOString();
  await env.accessor.upsertSingleSession({
    id,
    name: id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: taskId ?? null, setAt: null },
    startedAt: at,
    lastActivity: at,
    ...(taskId ? { agentHandle: `agent-${taskId.toLowerCase()}` } : {}),
    ...extra,
  });
  if (spawner) expect(await setSessionSpawnedBy(id, spawner, root)).toBe(true);
}

/** Run `cleo goal start` as the given session. */
function startAs(session: string, goal = slug) {
  vi.stubEnv('CLEO_SESSION_ID', session);
  return startGoal(goal, root);
}

const records = () =>
  existsSync(journal)
    ? readFileSync(journal, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

beforeEach(async () => {
  env = await createTestDb();
  root = env.tempDir;
  trace = join(root, 'trace');
  journal = join(root, '.cleo', 'audit', 'goal-start.jsonl');
  const dir = join(root, '.cleo', 'goals', slug);
  mkdirSync(dir, { recursive: true });
  path = join(dir, 'goal.yaml');
  writeFileSync(path, draft);
  runtime();
  vi.stubEnv('CLEO_HOME', join(root, '.cleo-home'));
  for (const key of ['CLEO_AGENT_ROLE', 'CLEO_AGENT_ID', 'CLEO_SESSION'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('PATH', root);
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    appendFileSync(trace, text);
    return true;
  });
  await seedTasks(env.accessor, [
    { id: 'T900', title: 'Epic', type: 'epic', status: 'active', priority: 'medium' },
    { id: 'T901', title: 'Task', type: 'task', status: 'active', priority: 'medium' },
  ]);
  await seed(ORCHESTRATOR);
  await seed(LEAD, ORCHESTRATOR, 'T900');
  await seed(WORKER, LEAD, 'T901');
  await seed(ROOT);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await env.cleanup();
});

describe('who may start a goal (D001)', () => {
  it('a lead starts for the orchestrator that spawned it, after the review, and is recorded', async () => {
    const provenance = {
      actor: { sessionId: LEAD, role: 'lead' },
      onBehalfOf: { sessionId: ORCHESTRATOR, role: 'orchestrator' },
      delegation: { kind: 'epic-spawn', epicId: 'T900' },
      source: 'command',
      command: `cleo goal start ${slug}`,
      authority: 'guardrail',
    };
    expect(await startAs(LEAD)).toEqual({ success: true, data: { ...receipt, ...provenance } });
    expect(records()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-/),
        type: 'started',
        slug,
        lock,
        runId: 'r1',
        harness: 'codex',
        ...provenance,
      },
    ]);
    const log = readFileSync(trace, 'utf8');
    expect(log).toContain(`status --json ${slug}\nLaunch review — ${slug} @ ${lock}`);
    expect(log).toContain('Checkout p95 under 250ms');
    expect(log).toMatch(/npm run test:checkout/);
    expect(log.endsWith(`\nstart ${slug} --session ${LEAD} --actor ${LEAD} --json\n`)).toBe(true);
  });

  it('an orchestrator starts for the owner', async () => {
    expect((await startAs(ORCHESTRATOR)).success).toBe(true);
    expect(records()).toMatchObject([
      {
        actor: { sessionId: ORCHESTRATOR, role: 'orchestrator' },
        onBehalfOf: owner,
        delegation: { kind: 'spawned-sessions', epicId: null },
        runId: 'r1',
      },
    ]);
  });

  it('a lead recorded by cleo orchestrate lead starts under that record', async () => {
    writeLeadRecord(root, {
      epicId: 'T900',
      processes: [],
      mode: 'detached',
      cleoSessionId: ROOT,
      providerSessionId: 'p1',
      providerCli: 'claude',
      mailbox: null,
      tempDir: null,
      startedAt: new Date().toISOString(),
    });
    expect(await startAs(ROOT)).toMatchObject({
      success: true,
      data: {
        actor: { role: 'lead' },
        onBehalfOf: owner,
        delegation: { kind: 'lead-record', epicId: 'T900' },
      },
    });
  });

  it('the owner starts from an owner-marked session', async () => {
    const db = await getDb(root);
    await seed('ses_owner');
    // The mark's own writer needs a terminal; goal start only reads it.
    const { eq } = await import('drizzle-orm');
    db.update(sessions)
      .set({ ownerAuthToken: OWNER_SESSION_MARK })
      .where(eq(sessions.id, 'ses_owner'))
      .run();
    expect(await startAs('ses_owner')).toMatchObject({
      success: true,
      data: {
        actor: { sessionId: 'ses_owner', role: 'owner' },
        delegation: { kind: 'owner-session' },
      },
    });
  });

  it('a root session may declare its lead or orchestrator role, and the record says so', async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', 'orchestrator');
    expect(await startAs(ROOT)).toMatchObject({
      success: true,
      data: { actor: { role: 'orchestrator' }, delegation: { kind: 'agent-role' } },
    });
  });

  async function expectRefused(session: string, fix: string) {
    expect(await startAs(session)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_NOT_DELEGATED', fix: expect.stringContaining(fix) },
    });
    expect(existsSync(trace)).toBe(false);
    expect(records()).toEqual([]);
  }

  it('refuses a worker and names how to request the goal', async () => {
    await expectRefused(WORKER, "cleo ask T901 --request '<question JSON>'");
  });

  it('does not let a worker promote itself by role, by spawning, or by its current task', async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    await seed('ses_child', WORKER, 'T901');
    await expectRefused(WORKER, 'cleo ask');
    await seed('ses_focus', LEAD, undefined, { taskWork: { taskId: 'T900', setAt: null } });
    await expectRefused('ses_focus', 'cleo ask');
  });

  it('refuses a lead whose spawner is a worker', async () => {
    await seed('ses_sublead', WORKER, 'T900');
    await expectRefused('ses_sublead', 'cleo ask');
  });

  it("refuses a worker process inside its lead's session", async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    await expectRefused(LEAD, 'cleo ask');
  });

  it('refuses a session with no recorded role, and one that has ended', async () => {
    await expectRefused(ROOT, 'cleo orchestrate lead');
    await seed('ses_ended', ORCHESTRATOR, 'T900', { status: 'ended' });
    await expectRefused('ses_ended', 'cleo session start');
  });
});

describe('the goal and the open-goal boundary', () => {
  it('uses the legacy CLEO draft', async () => {
    const legacy = join(root, '.opencode', 'goals', slug);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'goal.yaml'), draft);
    rmSync(path);
    expect((await startAs(LEAD)).success).toBe(true);
  });

  it.each([
    '',
    '../outside',
    '--force',
    'a'.repeat(65),
  ])('refuses slug %j before probing', async (invalid) => {
    expect(await startAs(LEAD, invalid)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(existsSync(trace)).toBe(false);
  });

  it('refuses a mismatched contract before probing', async () => {
    writeFileSync(path, draft.replace('id: checkout-latency', 'id: elsewhere'));
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('directory name') },
    });
    expect(existsSync(trace)).toBe(false);
  });

  it('refuses an older global-only status without ever trying start', async () => {
    runtime('exit 99', JSON.stringify({ schemaVersion: 1, goal: null }));
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { fix: expect.stringContaining('Upgrade open-goal') },
    });
    expect(readFileSync(trace, 'utf8')).toBe(`status --json ${slug}\n`);
  });

  it('keeps the code of a status refusal instead of asking for an upgrade', async () => {
    runtime('exit 99', '{"ok":false,"code":"E_STATE_CORRUPT","reason":"Bad run.json"}', 1);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { code: 'E_STATE_CORRUPT', message: 'Bad run.json' },
    });
  });

  it('keeps the runtime refusal code and reason, and records no start', async () => {
    runtime(`echo '{"ok":false,"code":"E_GOAL_LIVE","reason":"Already running"}'; exit 1`);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_LIVE',
        message: 'Already running',
        fix: expect.stringContaining(`cleo goal close ${slug} --outcome <file>`),
      },
    });
    expect(records()).toEqual([]);
  });

  it.each([
    ['started!', null],
    [JSON.stringify({ ...receipt, lock: 'wrong' }), 'r1'],
    [`${JSON.stringify(receipt)}'; echo '${JSON.stringify(receipt)}`, null],
  ])('does not claim success on %s, but records the attempt', async (line, runId) => {
    runtime(`echo '${line}'`);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_RUNTIME_FAILED' },
    });
    expect(records()).toMatchObject([{ type: 'unconfirmed', runId, actor: { sessionId: LEAD } }]);
  });

  it('does not start a goal it cannot record', async () => {
    mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
    symlinkSync(path, journal);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_START_FAILED' },
    });
    expect(readFileSync(path, 'utf8')).toBe(draft);
    expect(readFileSync(trace, 'utf8')).not.toContain('--session');
  });
});
