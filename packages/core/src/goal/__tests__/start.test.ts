/** Who may start a goal, what is recorded, and the open-goal JSON boundary (T15448). */
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { boundedExecOptions, formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimOffice, designateOffice, openOfficeStore } from '../../agents/office.js';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { OWNER_SESSION_MARK } from '../../security/owner-override-auth.js';
import { startImplicitSession } from '../../sessions/orphan-recovery.js';
import { TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  ensureAgentSession,
  getSession,
  IMPLICIT_SESSION_NOTE,
  setSessionSpawnedBy,
} from '../../store/session-store.js';
import { getDb } from '../../store/sqlite.js';
import { sessions } from '../../store/tasks-schema.js';
import { startGoal } from '../start.js';

// The real spawn, observable: only its stdio shows that stderr is not inherited.
vi.mock('node:child_process', { spy: true });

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
const HARNESS = 'harness-1';
const owner = { sessionId: null, role: 'owner' };

let env: TestDbEnv;
let root: string;
let path: string;
let trace: string;
let journal: string;

function runtime(
  start = `if [ "$CLEO_HOOK_PROVIDER" = claude-code ]; then echo '${JSON.stringify({ ...receipt, harness: 'claude' })}'; else echo '${JSON.stringify(receipt)}'; fi`,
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
function startAs(session: string, goal = slug, harnessSession?: string) {
  vi.stubEnv('CLEO_SESSION_ID', session);
  return startGoal(goal, root, harnessSession);
}

/** Record the worker's CLEO session as the one running in harness session `id`. */
const bindProvider = (source: string, id: string) =>
  bindTerminalToSession(WORKER, root, [{ key: `env:${source}=${id}`, kind: 'provider', source }]);

/** An epic lead's record, as `cleo orchestrate lead` writes it. */
const leadRecord = (cleoSessionId: string, providerSessionId: string) => ({
  epicId: 'T900',
  processes: [],
  mode: 'detached' as const,
  cleoSessionId,
  providerSessionId,
  providerCli: 'claude',
  mailbox: null,
  tempDir: null,
  startedAt: new Date().toISOString(),
});

/** The `--session` value of each start the runtime was asked for. */
const harnessSessions = () =>
  [...readFileSync(trace, 'utf8').matchAll(/^start --json \S+ --session (\S+)/gm)].map((m) => m[1]);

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
  for (const key of ['CLEO_AGENT_ROLE', 'CLEO_AGENT_ID', 'CLEO_SESSION', 'CLEO_HOOK_PROVIDER'])
    vi.stubEnv(key, undefined);
  for (const { envVar, rootEnvVar } of TERMINAL_KEY_SOURCES) {
    vi.stubEnv(envVar, undefined);
    if (rootEnvVar) vi.stubEnv(rootEnvVar, undefined);
  }
  // The one provider key set, with no ancestry: the harness that runs this
  // suite must not decide whose id it is (T15661).
  vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
  vi.stubEnv('CODEX_THREAD_ID', HARNESS);
  // A start wires the harness's hook config, so every home is this temp project (T15908).
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, join(root, 'home'));
  vi.stubEnv('CODEX_HOME', join(root, '.codex'));
  vi.stubEnv('KIMI_CODE_HOME', undefined);
  vi.stubEnv('OCGOAL_CONTINUATION_DRIVER', undefined);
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

describe('goal harness and independent verifier routing (T15744)', () => {
  const cli = join(
    dirname(createRequire(import.meta.url).resolve('@cleocode/goal/status')),
    'cli.js',
  );
  const providerSessions = [
    ['ANTIGRAVITY_CONVERSATION_ID', 'antigravity'],
    ['KIMI_CODE_SESSION_ID', 'kimi'],
    ['OPENCODE_SESSION_ID', 'opencode'],
  ] as const;
  const runFile = () => join(dirname(path), 'run.json');

  beforeEach(() => {
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv('XDG_DATA_HOME', join(root, 'data'));
    vi.stubEnv('XDG_CACHE_HOME', join(root, 'cache'));
    vi.stubEnv('PATH', `${root}:/usr/bin:/bin`);
    execFileSync('git', ['init', '-q'], { ...boundedExecOptions(), cwd: root });
    writeFileSync(
      path,
      draft
        .replace(/check: \{kind: command, .*/g, 'check: {kind: command, run: "true"}')
        .replace('essential: false', 'essential: true'),
    );
    writeFileSync(join(root, 'cleo-goal'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`);
  });

  it('T16778: Ctrl-C ends the engine and the rehearsal it runs, and no run exists', async () => {
    vi.stubEnv('CODEX_THREAD_ID', HARNESS);
    vi.stubEnv('CLEO_HOOK_PROVIDER', 'codex');
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll('run: "true"', 'run: "sleep 47.31"'));
    const rehearsals = () =>
      execFileSync('ps', ['-A', '-o', 'args='], { ...boundedExecOptions(), encoding: 'utf8' })
        .split('\n')
        .filter((line) => line.startsWith('sleep 47.31')).length;
    const started = startAs(LEAD);
    await vi.waitFor(() => expect(rehearsals()).toBeGreaterThan(0), { timeout: 30_000 });
    // What a terminal's Ctrl-C raises here; the signal itself would reach the test runner too.
    process.emit('SIGINT');
    expect(await started).toMatchObject({ success: false, error: { code: 'E_INTERRUPTED' } });
    expect(rehearsals()).toBe(0);
    expect(existsSync(runFile())).toBe(false);
  }, 90_000);

  it.each(
    providerSessions,
  )('refuses an unsupported verifier on %s, then permits explicit delegation', async (source, origin) => {
    vi.stubEnv(source, HARNESS);
    vi.stubEnv('CLEO_HOOK_PROVIDER', 'codex');
    const spawn = vi.mocked(spawnChild);
    spawn.mockClear();
    const refused = await startAs(LEAD);
    // OpenCode and Kimi are refused before the runtime is asked for a run (T15908).
    expect(
      spawn.mock.calls.find(([, args]) => args?.[0] === 'start')?.[2]?.env?.['CLEO_HOOK_PROVIDER'],
    ).toBe(origin === 'antigravity' ? origin : undefined);
    if (refused.success) throw new Error('Unexpected admission');
    expect(refused.error.code).toBe('E_CAPABILITY');
    if (origin === 'opencode') {
      // Its plugin starts the goal, so the fix gives that one route and nothing else.
      expect(refused.error.fix).toBe(
        `Restart OpenCode to load it, then run /goal start ${slug} in OpenCode.`,
      );
    } else {
      expect(refused.error.fix).toContain(`cleo goal start ${slug} --session`);
      expect(refused.error.fix).toContain(origin);
      expect(refused.error.fix).toContain('open-goal');
      expect(refused.error.fix).toContain('cleo session list --status active');
      expect(refused.error.fix).toContain('printenv CODEX_THREAD_ID');
      expect(refused.error.fix).toContain('printenv CLAUDE_CODE_SESSION_ID');
      expect(refused.error.fix).toContain('pending');
    }
    expect(existsSync(runFile())).toBe(false);
    expect(records()).toMatchObject([
      { type: 'refused', harnessSessionId: HARNESS, code: 'E_CAPABILITY' },
    ]);

    await bindProvider('CLAUDE_CODE_SESSION_ID', 'worker-1');
    const launched = await startAs(LEAD, slug, 'worker-1');
    expect(launched).toMatchObject({
      success: true,
      data: { harness: 'claude', originHarness: origin },
    });
    expect(records()[1]).toMatchObject({
      type: 'started',
      harnessSessionId: 'worker-1',
      harness: 'claude',
      originHarness: origin,
      actor: { sessionId: LEAD },
    });
    expect(JSON.parse(readFileSync(runFile(), 'utf8'))).toMatchObject({
      sessionID: 'worker-1',
      harness: { name: 'claude' },
    });

    // Exercise the installed runtime's actual verifier round without starting a live agent.
    writeFileSync(
      join(root, 'claude'),
      '#!/bin/sh\necho "$OCGOAL_VERIFIER_CHILD $*" > verifier\ncat >> verifier\nexit 1\n',
      { mode: 0o755 },
    );
    const opts = {
      cwd: root,
      env: { ...process.env, CLEO_HOOK_PROVIDER: 'claude-code' },
      timeout: 15000,
    };
    execFileSync(
      process.execPath,
      [cli, 'claim', '--session', 'worker-1', '--summary', 'Check the correction'],
      opts,
    );
    execFileSync(process.execPath, [cli, 'tick'], {
      ...opts,
      input: JSON.stringify({ session_id: 'worker-1' }),
    });
    const prompt = readFileSync(join(root, 'verifier'), 'utf8');
    expect(prompt).toContain('1 -p');
    expect(prompt).toContain('Read,Grep,Glob');
    expect(prompt).toContain('Does docs/perf.md explain');
    expect(JSON.parse(readFileSync(runFile(), 'utf8')).verdict.passed).toBe(false);
  });

  it.each([
    ['CLAUDE_CODE_SESSION_ID', 'claude'],
    ['CODEX_THREAD_ID', 'codex'],
  ])('starts directly from %s with a required verifier check', async (source, harness) => {
    vi.stubEnv(source, HARNESS);
    expect(await startAs(LEAD)).toMatchObject({ success: true, data: { harness } });
    expect(JSON.parse(readFileSync(runFile(), 'utf8'))).toMatchObject({
      sessionID: HARNESS,
      harness: { name: harness },
    });
  });

  it.each([
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
  ])('routes a verifier plus human check on %s to owner approval without a delegation loop', async (source) => {
    vi.stubEnv(source, HARNESS);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        'check: {kind: command, run: "true"}',
        'check: {kind: human, ask: "Approve the measured result?"}',
      ),
    );
    const result = await startAs(LEAD);
    if (result.success) throw new Error('Unexpected admission');
    expect(result.error.code).toBe('E_CAPABILITY');
    expect(result.error.message).toContain('approval from the owner');
    expect(result.error.fix).toContain('owner approval');
    expect(result.error.fix).toContain('OpenCode goal_start');
    expect(result.error.fix).not.toMatch(/--session|cannot verify|detached verifier/i);
    expect(existsSync(runFile())).toBe(false);
  });

  it.each([
    'KIMI_CODE_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
  ])('offers a bound session for a continuation refusal on %s', async (source) => {
    vi.stubEnv(source, HARNESS);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        /check: \{kind: verifier, .*/,
        'check: {kind: command, run: "true"}',
      ),
    );
    // The pinned CLI does not yet recognise Antigravity's provider name.
    if (source === 'ANTIGRAVITY_CONVERSATION_ID') {
      runtime(
        `echo '{"ok":false,"code":"E_CAPABILITY","reason":"Every goal needs continuation"}'; exit 1`,
      );
    }
    const result = await startAs(LEAD);
    if (result.success) throw new Error('Unexpected admission');
    expect(result.error.code).toBe('E_CAPABILITY');
    expect(result.error.fix).toMatch(/continuation/i);
    expect(result.error.fix).toContain(`cleo goal start ${slug} --session`);
    expect(result.error.fix).toContain('Claude Code');
    expect(result.error.fix).toContain('Codex');
    expect(result.error.fix).not.toMatch(/verifier|owner approval/i);
  });

  it('starts a verifier goal in a target that runs under CLEO_AGENT_ID', async () => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', HARNESS);
    const key = 'env:CODEX_THREAD_ID=agent-thread|agent:helper';
    await bindTerminalToSession(WORKER, root, [{ key, kind: 'agent', source: 'CODEX_THREAD_ID' }]);
    expect(await startAs(LEAD, slug, 'agent-thread')).toMatchObject({
      success: true,
      data: { harness: 'codex', wiring: { harness: 'codex', status: 'installed' } },
    });
    expect(JSON.parse(readFileSync(runFile(), 'utf8'))).toMatchObject({
      sessionID: 'agent-thread',
      harness: { name: 'codex' },
    });
  });

  it('starts a verifier goal in a target only its epic lead record names', async () => {
    vi.stubEnv('CODEX_THREAD_ID', HARNESS);
    writeLeadRecord(root, leadRecord(LEAD, 'lead-thread'));
    expect(await startAs(ORCHESTRATOR, slug, 'lead-thread')).toMatchObject({
      success: true,
      data: { harness: 'claude', wiring: { harness: 'claude', status: 'installed' } },
    });
    expect(JSON.parse(readFileSync(runFile(), 'utf8'))).toMatchObject({
      sessionID: 'lead-thread',
      harness: { name: 'claude' },
    });
  });

  it('warns, then starts in a target spawned with only CLEO_SESSION_ID', async () => {
    vi.stubEnv('CODEX_THREAD_ID', HARNESS);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        /check: \{kind: verifier, .*/,
        'check: {kind: command, run: "true"}',
      ),
    );
    // Its spawn recorded the session, but no row names its harness session.
    expect(await startAs(LEAD, slug, 'spawned-thread')).toMatchObject({
      success: true,
      data: {
        wiring: {
          harness: null,
          status: 'not-wired',
          nextStep: expect.stringContaining('cleo goal install --harness claude'),
        },
      },
    });
    expect(JSON.parse(readFileSync(runFile(), 'utf8')).sessionID).toBe('spawned-thread');
    expect(readFileSync(trace, 'utf8')).toMatch(/Next step: .*spawned-thread/);
  });

  it('never borrows the caller verifier for an unbound or ambiguous target', async () => {
    vi.stubEnv('CODEX_THREAD_ID', HARNESS);
    vi.stubEnv('CLEO_HOOK_PROVIDER', 'codex');
    for (const source of ['CLAUDE_CODE_SESSION_ID', 'KIMI_CODE_SESSION_ID'])
      await bindProvider(source, 'shared');
    for (const id of ['unbound', 'shared']) {
      expect(await startAs(LEAD, slug, id)).toMatchObject({
        success: false,
        error: {
          code: 'E_CAPABILITY',
          message: expect.stringContaining(
            `--session target ${id} (not in CLEO records), not this`,
          ),
          // The caller exported CLEO_HOOK_PROVIDER above, and it changed nothing.
          fix: expect.stringMatching(
            /CLEO_HOOK_PROVIDER does not set .*own session .*env -u CLEO_SESSION_ID cleo session resume/,
          ),
        },
      });
    }
    expect(existsSync(runFile())).toBe(false);
  });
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
    const target = join(root, '.codex', 'hooks.json');
    expect(await startAs(LEAD)).toEqual({
      success: true,
      data: {
        ...receipt,
        ...provenance,
        wiring: {
          harness: 'codex',
          status: 'installed',
          target,
          nextStep: expect.stringContaining('/hooks in Codex'),
        },
      },
    });
    expect(records()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-/),
        type: 'started',
        slug,
        lock,
        runId: 'r1',
        harness: 'codex',
        harnessSessionId: HARNESS,
        hookFile: target,
        ...provenance,
        note: 'provenance not forwarded',
      },
    ]);
    const log = readFileSync(trace, 'utf8');
    expect(log).toContain(`status --json ${slug}\nLaunch review — ${slug} @ ${lock}`);
    expect(log).toContain('Checkout p95 under 250ms');
    expect(log).toMatch(/npm run test:checkout/);
    expect(
      log.endsWith(
        `\nstart --json ${slug} --session ${HARNESS} --actor ${LEAD} --on-behalf-of ${ORCHESTRATOR} --delegation epic-spawn:T900 --source command\n`,
      ),
    ).toBe(true);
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
    writeLeadRecord(root, leadRecord(ROOT, 'p1'));
    expect(await startAs(ROOT)).toMatchObject({
      success: true,
      data: {
        harness: 'claude',
        actor: { role: 'lead' },
        onBehalfOf: owner,
        delegation: { kind: 'lead-record', epicId: 'T900' },
      },
    });
    // The record's harness session wins over the environment's; --session wins over both.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-1');
    await startAs(ROOT);
    await startAs(ROOT, slug, 'explicit-1');
    expect(harnessSessions()).toEqual(['p1', 'p1', 'explicit-1']);
  });

  it.each([
    ['CLAUDE_CODE_SESSION_ID', 'claude-1'],
    ['CODEX_THREAD_ID', 'thread-1'],
  ])('ties the goal to the harness session in %s, not the CLEO session', async (envVar, id) => {
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv(envVar, id);
    expect((await startAs(LEAD)).success).toBe(true);
    expect(harnessSessions()).toEqual([id]);
    expect(records()).toMatchObject([{ actor: { sessionId: LEAD }, harnessSessionId: id }]);
  });

  it('refuses when no harness session is known, never passing the CLEO id for one', async () => {
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_SESSION_REQUIRED',
        fix: `cleo goal start ${slug} --session <harness session id>`,
      },
    });
    expect(existsSync(trace)).toBe(false);
    expect(records()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-/),
        type: 'refused',
        slug,
        actor: { sessionId: LEAD, role: 'lead' },
        harnessSessionId: null,
        code: 'E_GOAL_SESSION_REQUIRED',
        reason: expect.stringContaining('no session id'),
      },
    ]);
    expect((await startAs(LEAD, slug, 'explicit-1')).success).toBe(true);
    expect(harnessSessions()).toEqual(['explicit-1']);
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

  /** Answer `agentmbx lead state` with `state`; `null` is an AgentMBX that fails. */
  function agentmbx(state: object | null) {
    writeFileSync(
      join(root, '.cleo', 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: 'goal-project', name: 'Goal fixture' }),
    );
    const reply = state ? `echo '${JSON.stringify({ key: 'goal-project', ...state })}'` : 'exit 1';
    writeFileSync(join(root, 'agentmbx'), `#!/bin/sh\n${reply}\n`, { mode: 0o755 });
    vi.stubEnv('CLEO_AGENTMBX_BIN', join(root, 'agentmbx'));
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
  }
  const noLead = { epoch: 0, state: 'none', evidence: null, head: null, liveness: null };
  const liveLead = {
    epoch: 1,
    state: 'live',
    evidence: null,
    head: {
      agent: 'the-lead',
      host: 'box',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'codex', session_id: HARNESS },
    },
  };

  /** Seat `the-lead` in the project office for a day from `now`, and give ROOT that name. */
  async function seatOffice(now = new Date()) {
    const scope = { kind: 'project', projectId: 'goal-project', ref: '' } as const;
    const store = await openOfficeStore();
    const named = designateOffice(store, {
      scope,
      designee: 'the-lead',
      designatedBy: 'owner',
      expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
      now,
    });
    claimOffice(store, { scope, agent: 'the-lead', epoch: named.offer?.epoch ?? -1, now });
    await seed(ROOT, undefined, undefined, { agentHandle: 'the-lead' });
  }

  it('the holder of the project office starts, also after a restart', async () => {
    agentmbx(noLead);
    await seatOffice();
    expect(await startAs(ROOT)).toMatchObject({
      success: true,
      data: { actor: { sessionId: ROOT, role: 'lead' }, delegation: { kind: 'project-lead' } },
    });
    await seed(ROOT, undefined, undefined, { agentHandle: 'the-lead', status: 'ended' });
    const again = { agentHandle: 'the-lead', parentSessionId: ROOT };
    await seed('ses_again', undefined, undefined, again);
    expect((await startAs('ses_again')).success).toBe(true);
  });

  it.each([
    ['its designation expired', noLead, new Date(Date.now() - 2 * 86_400_000)],
    ['AgentMBX does not answer', null, undefined],
    [
      'AgentMBX names another live lead',
      { ...liveLead, head: { ...liveLead.head, agent: 'other' } },
      undefined,
    ],
    [
      'another lead is only stale',
      { ...liveLead, state: 'stale', head: { ...liveLead.head, agent: 'other' } },
      undefined,
    ],
  ])('the office does not count when %s', async (_why, state, seatedAt) => {
    agentmbx(state);
    await seatOffice(seatedAt);
    await expectRefused(ROOT, 'cleo session board --lead', 'unknown');
  });

  it('the office does not count when the caller switched AgentMBX off', async () => {
    agentmbx(noLead);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    vi.stubEnv('CLEO_AGENTMBX_BIN', undefined);
    await seatOffice();
    await expectRefused(ROOT, 'cleo session board --lead', 'unknown');
  });

  it("the office does not pass to a claimed name, a live lead's child, a copy or a worker's successor", async () => {
    agentmbx(noLead);
    await seatOffice();
    const child = { agentHandle: 'the-lead', parentSessionId: ROOT };
    await seed('ses_child', undefined, undefined, child);
    await expectRefused('ses_child', 'cleo');
    await env.accessor.removeSingleSession('ses_child');
    await seed('ses_copy', undefined, undefined, { agentHandle: 'the-lead' });
    await expectRefused('ses_copy', 'cleo session board --lead', 'unknown');
    await env.accessor.removeSingleSession('ses_copy');
    await seed(ROOT, undefined, undefined, { status: 'ended' });

    vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
    await seed('ses_env', undefined, undefined, { agentIdentifier: 'the-lead' });
    await expectRefused('ses_env', 'cleo session board --lead', 'unknown');
    await env.accessor.removeSingleSession('ses_env');
    vi.stubEnv('CLEO_AGENT_ID', undefined);

    // A task worker ended; its successor takes the lead's name, directly or one step removed.
    await seed('ses_worker', ORCHESTRATOR, 'T901');
    await seed('ses_worker', undefined, undefined, {
      agentHandle: 'agent-t901',
      spawnedBySessionId: ORCHESTRATOR,
      status: 'ended',
    });
    await seed('ses_next', undefined, undefined, {
      agentHandle: 'the-lead',
      parentSessionId: 'ses_worker',
    });
    await expectRefused('ses_next', 'cleo ask');
    await seed('ses_next', undefined, undefined, {
      agentHandle: 'the-lead',
      parentSessionId: 'ses_worker',
      status: 'ended',
    });
    await seed('ses_last', undefined, undefined, {
      agentHandle: 'the-lead',
      parentSessionId: 'ses_next',
    });
    await expectRefused('ses_last', 'cleo ask');
  });

  it('the verified project lead starts without a declared role, and its child does not', async () => {
    agentmbx(liveLead);
    await seed('ses_child', undefined, undefined, { parentSessionId: ROOT });
    await expectRefused('ses_child', 'cleo');
    expect(await startAs(ROOT)).toMatchObject({
      success: true,
      data: { actor: { sessionId: ROOT, role: 'lead' }, delegation: { kind: 'project-lead' } },
    });
  });

  it('a Claude lead starts a goal in a Codex worker session; a refusal names the failing half', async () => {
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-1');
    // Neither half is on record: the caller is refused, and the target's gap is named too.
    expect(await startAs(ROOT, slug, 'thread-9')).toMatchObject({
      success: false,
      error: { fix: expect.stringContaining('do not say which harness the target thread-9') },
    });
    await bindProvider('CODEX_THREAD_ID', 'thread-9');
    expect(await startAs(ROOT, slug, 'thread-9')).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_NOT_DELEGATED',
        message: expect.stringContaining("Your own session's authority failed"),
        fix: expect.stringMatching(
          /cleo session board --lead.*CLEO_AGENT_ROLE=lead.*thread-9 is ready \(codex\)/,
        ),
      },
    });
    expect(existsSync(join(root, '.codex'))).toBe(false);
    // The hook wired is the target's, not the caller's.
    expect(await startAs(LEAD, slug, 'thread-9')).toMatchObject({
      success: true,
      data: {
        harness: 'codex',
        originHarness: 'claude-code',
        // The hook file is this caller's CODEX_HOME, which the target may not share.
        wiring: {
          harness: 'codex',
          status: 'installed',
          target: join(root, '.codex', 'hooks.json'),
          nextStep: expect.stringMatching(/\.codex\/hooks\.json.*another CODEX_HOME/),
        },
      },
    });
    expect(harnessSessions()).toEqual(['thread-9']);
    expect(records().at(-1)).not.toHaveProperty('hookFile');
    expect(existsSync(join(root, '.claude'))).toBe(false);
  });

  async function expectRefused(session: string, fix: string, reason = 'worker') {
    const before = records().length;
    expect(await startAs(session)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_NOT_DELEGATED', fix: expect.stringContaining(fix) },
    });
    expect(existsSync(trace)).toBe(false);
    expect(records().slice(before)).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-/),
        type: 'refused',
        slug,
        actor: { sessionId: session, role: reason === 'worker' ? 'worker' : null },
        harnessSessionId: HARNESS,
        code: 'E_GOAL_NOT_DELEGATED',
        reason,
      },
    ]);
  }

  it('refuses a worker and names the goal, a real task, the lead and one runnable request', async () => {
    await expectRefused(WORKER, 'cleo ask T901 --request ');
    const refused = await startAs(WORKER);
    if (refused.success) throw new Error('Unexpected admission');
    expect(refused.error.message).toContain(`request goal ${slug}`);
    expect(refused.error.message).toContain(`agent-t900, session ${LEAD} can start`);
    const [, request = ''] = refused.error.fix?.match(/--request '([^']+)'$/) ?? [];
    expect(JSON.parse(request)).toMatchObject({
      question: `Start goal ${slug}?`,
      options: [{ label: 'Start' }, { label: 'Not now' }],
      recommended: 'Start',
    });
  });

  it('a worker without a task of its own asks on the one the goal links, never on a placeholder', async () => {
    await seed('ses_idle', undefined, undefined, { parentSessionId: ROOT });
    const none = await startAs('ses_idle');
    expect(none).toMatchObject({ error: { fix: expect.stringContaining('cleo focus') } });
    expect(JSON.stringify(none)).not.toMatch(/<taskId>|cleo ask/);
    expect(none).toMatchObject({ error: { message: expect.stringContaining(ROOT) } });
    // T999 is not in this project's store.
    writeFileSync(path, `${draft}\ncleo: {tasks: [{id: T999}, {id: T901}]}\n`);
    expect(await startAs('ses_idle')).toMatchObject({
      error: { fix: expect.stringContaining('cleo ask T901 ') },
    });
  });

  describe("a conversation's own agent (T16228)", () => {
    const declare = `CLEO_AGENT_ROLE=lead cleo goal start ${slug}`;
    const codexKey = (id: string, suffix = '') => ({
      key: `env:CODEX_THREAD_ID=${id}${suffix}`,
      kind: suffix ? ('agent' as const) : ('provider' as const),
      source: 'CODEX_THREAD_ID',
    });
    /** The implicit session of this Codex thread, and the named one CLEO opened under it. */
    async function conversation() {
      vi.stubEnv('CODEX_SESSION_ID', HARNESS);
      const implicit = (await startImplicitSession(root))?.sessionId ?? '';
      vi.stubEnv('CLEO_AGENT_ID', 'the-primary');
      const named = (await ensureAgentSession(root)) ?? '';
      vi.stubEnv('CLEO_AGENT_ID', undefined);
      expect(await getSession(implicit, root)).toMatchObject({
        notes: [IMPLICIT_SESSION_NOTE],
        parentSessionId: null,
      });
      expect(await getSession(named, root)).toMatchObject({
        agentHandle: 'the-primary',
        parentSessionId: implicit,
        spawnedBySessionId: null,
      });
      return { implicit, named };
    }

    it.each([
      'implicit',
      'named',
    ] as const)('the %s session starts once its agent says it leads, and nothing is ended', async (which) => {
      const ids = await conversation();
      await expectRefused(ids[which], declare, 'undeclared');
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      // Naming its own harness session changes nothing.
      expect(await startAs(ids[which], slug, HARNESS)).toMatchObject({
        success: true,
        data: {
          actor: { sessionId: ids[which], role: 'lead' },
          delegation: { kind: 'agent-role' },
        },
      });
      for (const id of Object.values(ids))
        expect((await getSession(id, root))?.status).toBe('active');
    });

    it('an implicit session that spawned workers needs no declaration', async () => {
      const { implicit } = await conversation();
      await seed('ses_spawned', implicit, 'T901');
      expect(await startAs(implicit)).toMatchObject({
        success: true,
        data: { delegation: { kind: 'spawned-sessions' } },
      });
    });

    it('gives neither session a goal in another harness session', async () => {
      const { implicit, named } = await conversation();
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      for (const id of [implicit, named])
        expect(await startAs(id, slug, 'thread-9')).toMatchObject({
          error: { code: 'E_GOAL_NOT_DELEGATED' },
        });
      expect(existsSync(trace)).toBe(false);
    });

    it('a recorded spawner makes it a worker, also through a later session of its conversation', async () => {
      const { implicit, named } = await conversation();
      expect(await setSessionSpawnedBy(named, ORCHESTRATOR, root)).toBe(true);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      await expectRefused(named, 'cleo');
      await expectRefused(implicit, 'cleo session start', 'implicit');
    });

    it.each([
      ['a native subagent of the thread', 'another-root'],
      ['a harness that does not name its root conversation', undefined],
    ])('refuses %s, whatever role it inherits', async (_who, rootId) => {
      const { implicit, named } = await conversation();
      vi.stubEnv('CODEX_SESSION_ID', rootId);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      await expectRefused(implicit, 'cleo session start', 'implicit');
      await expectRefused(named, 'cleo');
    });

    it("refuses a child that is not bound to the caller's conversation", async () => {
      const { implicit } = await conversation();
      await seed('ses_elsewhere', undefined, undefined, { parentSessionId: implicit });
      await bindTerminalToSession('ses_elsewhere', root, [codexKey('thread-9', '|agent:helper')]);
      vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
      await expectRefused('ses_elsewhere', 'cleo');
    });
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
    await expectRefused(ROOT, 'cleo orchestrate lead', 'unknown');
    await seed('ses_ended', ORCHESTRATOR, 'T900', { status: 'ended' });
    await expectRefused('ses_ended', 'cleo session start', 'unbound');
  });

  it('revokes a spawned lead when its orchestrator ends', async () => {
    await seed(ORCHESTRATOR, undefined, undefined, { status: 'ended' });
    await expectRefused(LEAD, 'cleo ask');
  });

  it.each([
    ORCHESTRATOR,
    LEAD,
    ROOT,
  ])('gives an agent that adopted the tab of %s no standing', async (id) => {
    vi.stubEnv('TERM_SESSION_ID', 'tab-1');
    await bindTerminalToSession(id, root, [
      { key: 'env:TERM_SESSION_ID=tab-1', source: 'TERM_SESSION_ID', kind: 'terminal' },
    ]);
    // One harness only: a second (the default Codex id) leaves the caller unbound.
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'claude-1');
    vi.stubEnv('CLEO_AGENT_ROLE', 'orchestrator');
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    expect(await startGoal(slug, root)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_NOT_DELEGATED' },
    });
    expect(records()).toMatchObject([
      { type: 'refused', actor: { sessionId: id, role: null }, reason: 'adopted' },
    ]);
    expect(existsSync(trace)).toBe(false);
  });

  it('keeps the refusal when it cannot be recorded', async () => {
    mkdirSync(join(root, '.cleo', 'audit'), { recursive: true });
    symlinkSync(path, journal);
    expect(await startAs(WORKER)).toMatchObject({ error: { code: 'E_GOAL_NOT_DELEGATED' } });
    expect(readFileSync(path, 'utf8')).toBe(draft);
    expect(readFileSync(trace, 'utf8')).toContain('Refusal not recorded');
  });
});

describe('goal start connects the harness (T15908)', () => {
  const started = () =>
    existsSync(trace) && readFileSync(trace, 'utf8').includes(`start --json ${slug}`);
  const as = (source: string) => {
    vi.stubEnv('CODEX_THREAD_ID', undefined);
    vi.stubEnv(source, HARNESS);
    const harness = source === 'KIMI_CODE_SESSION_ID' ? 'kimi' : 'antigravity';
    if (source.startsWith('KIMI') || source.startsWith('ANTIGRAVITY'))
      runtime(`echo '${JSON.stringify({ ...receipt, harness })}'`);
  };

  it.each([
    ['CLAUDE_CODE_SESSION_ID', 'claude', '.claude/settings.local.json'],
    ['CODEX_THREAD_ID', 'codex', '.codex/hooks.json'],
    ['ANTIGRAVITY_CONVERSATION_ID', 'antigravity', '.agents/hooks.json'],
  ])('%s: wires once, keeps unrelated settings and repeats without a change', async (source, harness, file) => {
    as(source);
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    const mine = { hooks: [{ type: 'command', command: 'my-own-hook' }] };
    writeFileSync(
      target,
      JSON.stringify(
        harness === 'antigravity'
          ? { mine: { Stop: [{ type: 'command', command: 'my-own-hook' }] } }
          : { ...(harness === 'claude' ? { model: 'mine' } : {}), hooks: { Stop: [mine] } },
      ),
    );
    expect(await startAs(LEAD)).toMatchObject({
      success: true,
      data: { wiring: { harness, status: expect.stringMatching(/installed|updated/), target } },
    });
    const wired = readFileSync(target, 'utf8');
    expect(wired).toContain('cleo hook stop');
    expect(wired).toContain('my-own-hook');
    if (harness === 'claude') expect(JSON.parse(wired)).toMatchObject({ model: 'mine' });
    expect(wired).not.toMatch(/permission|approval|trust/i);
    // The hook is named before the runtime is asked for a run.
    const log = readFileSync(trace, 'utf8');
    expect(log.indexOf('Stop hook: ')).toBeGreaterThan(-1);
    expect(log.indexOf('Stop hook: ')).toBeLessThan(log.indexOf(`start --json ${slug}`));

    expect(await startAs(LEAD)).toMatchObject({
      success: true,
      data: { wiring: { status: 'unchanged' } },
    });
    expect(readFileSync(target, 'utf8')).toBe(wired);
  });

  it.each([
    ['CLAUDE_CODE_SESSION_ID', '.claude/settings.local.json', true],
    ['CLAUDE_CODE_SESSION_ID', '.claude/settings.local.json', false],
    ['CODEX_THREAD_ID', '.codex/hooks.json', true],
    ['CODEX_THREAD_ID', '.codex/hooks.json', false],
  ])('%s: keeps the mode of %s, and the link (%s)', async (source, file, linked) => {
    as(source);
    const real = linked ? join(root, 'dotfiles', 'hooks.json') : join(root, file);
    mkdirSync(dirname(real));
    writeFileSync(real, '{"mine":true}', { mode: 0o600 });
    if (linked) {
      mkdirSync(dirname(join(root, file)));
      symlinkSync(real, join(root, file));
    }
    expect((await startAs(LEAD)).success).toBe(true);
    expect(lstatSync(join(root, file)).isSymbolicLink()).toBe(linked);
    if (process.platform !== 'win32') expect(lstatSync(real).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toMatchObject({ mine: true });
    expect(readFileSync(real, 'utf8')).toContain('cleo hook stop');
  });

  it('does not ask again for a trust Codex has on record (T16686)', async () => {
    as('CODEX_THREAD_ID');
    const step = async () => {
      const started = await startAs(LEAD);
      if (!started.success) throw new Error(started.error.message);
      return started.data.wiring?.nextStep ?? '';
    };
    const ask = 'trust the "cleo hook stop" entry';
    expect(await step()).toContain(ask);
    expect(await step()).toContain(ask);
    const file = join(root, '.codex', 'hooks.json');
    writeFileSync(
      join(root, '.codex', 'config.toml'),
      `[hooks.state.${JSON.stringify(`${file}:stop:0:0`)}]\ntrusted_hash = "x"\n`,
    );
    expect(await step()).not.toContain(ask);
  });

  it('starts nothing when the hook cannot be written, and leaves the file alone', async () => {
    as('CLAUDE_CODE_SESSION_ID');
    mkdirSync(join(root, '.claude'));
    const file = join(root, '.claude', 'settings.local.json');
    writeFileSync(file, '{ broken');
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_INSTALL_FAILED', fix: expect.stringMatching(/./) },
    });
    expect(started()).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ broken');
    expect(records()).toMatchObject([{ type: 'refused', code: 'E_GOAL_INSTALL_FAILED' }]);
  });

  it('refuses Kimi outside its launch home, then starts inside it', async () => {
    as('KIMI_CODE_SESSION_ID');
    const refused = await startAs(LEAD);
    const home = join(root, '.cleo-kimi');
    expect(refused).toMatchObject({
      success: false,
      error: { code: 'E_CAPABILITY', fix: expect.stringContaining(`KIMI_CODE_HOME=${home} kimi`) },
    });
    expect(started()).toBe(false);
    vi.stubEnv('KIMI_CODE_HOME', home);
    expect(await startAs(LEAD)).toMatchObject({
      success: true,
      data: { wiring: { harness: 'kimi', status: 'unchanged' } },
    });
  });

  it('refuses a harness with no Stop hook unless a continuation driver is declared', async () => {
    as('GEMINI_SESSION_ID');
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: { code: 'E_CAPABILITY', fix: expect.stringContaining('--session') },
    });
    expect(started()).toBe(false);
    vi.stubEnv('OCGOAL_CONTINUATION_DRIVER', 'orca');
    expect(await startAs(LEAD)).toMatchObject({
      success: true,
      data: { wiring: { status: 'not-wired', nextStep: expect.stringContaining('gemini') } },
    });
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

  it.each(['', '--force', 'a b'])('refuses harness session %j before probing', async (invalid) => {
    expect(await startAs(LEAD, slug, invalid)).toMatchObject({
      success: false,
      error: { code: 'E_VALIDATION' },
    });
    expect(existsSync(trace)).toBe(false);
  });

  it('forwards the provenance to a runtime that records it', async () => {
    const provenance = {
      actor: ORCHESTRATOR,
      onBehalfOf: 'owner',
      delegation: 'spawned-sessions',
      source: 'command',
    };
    runtime(`echo '${JSON.stringify({ ...receipt, provenance })}'`);
    expect(await startAs(ORCHESTRATOR)).toMatchObject({ success: true, data: { provenance } });
    expect(records()).toHaveLength(1);
    expect(records()[0]).not.toHaveProperty('note');
  });

  it('starts without the provenance flags when the runtime rejects them, and says so', async () => {
    runtime(
      `case "$*" in *--delegation*) echo '{"ok":false,"code":"E_USAGE","reason":"unknown flag"}'; exit 2;; esac
echo '${JSON.stringify(receipt)}'`,
    );
    expect((await startAs(LEAD)).success).toBe(true);
    expect(readFileSync(trace, 'utf8')).toMatch(/start --json \S+ --session \S+\n$/);
    expect(records()).toMatchObject([{ type: 'started', note: 'provenance not forwarded' }]);
  });

  it('T16778: takes the answer of an engine that then never exits, and ends it', async () => {
    // Ends on SIGKILL only, or by itself after 20 seconds.
    runtime(
      `trap '' TERM INT
echo '${JSON.stringify(receipt)}'
echo $$ > engine.pid
(/bin/sleep 4; echo told > hint) >/dev/null 2>&1 &
i=0; while [ $i -lt 40 ]; do /bin/sleep 0.5; i=$((i+1)); done`,
    );
    const begun = Date.now();
    expect((await startAs(LEAD)).success).toBe(true);
    expect(Date.now() - begun).toBeLessThan(10_000);
    const pid = Number(readFileSync(join(root, 'engine.pid'), 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    // What it started, such as the hint to copy the goal, may finish.
    await vi.waitFor(() => expect(existsSync(join(root, 'hint'))).toBe(true), { timeout: 10_000 });
    expect(records()).toMatchObject([{ type: 'started' }]);
  }, 60_000);

  it('T16778: does not launch again when a hung engine answered E_USAGE before our hard exit', async () => {
    runtime(
      `trap '' TERM INT
 echo '${JSON.stringify({ ok: false, code: 'E_USAGE', reason: 'unknown flag' })}'
 i=0; while [ $i -lt 16 ]; do /bin/sleep 0.5; i=$((i+1)); done`,
    );
    const result = await startAs(LEAD);
    expect(result).toMatchObject({ success: false, error: { code: 'E_USAGE' } });
    expect(harnessSessions()).toEqual([HARNESS]);
    expect(records()).toMatchObject([{ type: 'refused', code: 'E_USAGE' }]);
  }, 30_000);

  it('T16778: unexpected signal after a matching receipt is unconfirmed, never another launch', async () => {
    runtime(`echo '${JSON.stringify(receipt)}'; kill -KILL $$`);
    const result = await startAs(LEAD);
    expect(result).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_RUNTIME_FAILED', fix: expect.stringContaining('ocg status') },
    });
    expect(harnessSessions()).toEqual([HARNESS]);
    expect(records()).toMatchObject([{ type: 'unconfirmed', runId: null }]);
  });

  it('T16778: waits for an engine that is quiet for long, and says what it waits for', async () => {
    runtime(`/bin/sleep 11; echo '${JSON.stringify(receipt)}'`);
    expect((await startAs(LEAD)).success).toBe(true);
    expect(readFileSync(trace, 'utf8')).toMatch(
      new RegExp(`waits for the goal engine to start ${slug}.*Ctrl-C`),
    );
  }, 60_000);

  it('retries a stderr-only usage error and keeps the prose of both attempts from the user', async () => {
    runtime(
      `echo "older ocg prose" >&2
case "$*" in *--delegation*) exit 2;; esac
echo '${JSON.stringify(receipt)}'`,
    );
    // An inherited stderr bypasses process.stderr.write, so the spawn itself is checked too.
    const spawn = vi.mocked(spawnChild);
    spawn.mockClear();
    expect((await startAs(LEAD)).success).toBe(true);
    const starts = spawn.mock.calls.filter(([, args]) => args?.[0] === 'start');
    expect(starts.map(([, , options]) => options?.stdio)).toEqual([
      ['ignore', 'pipe', 'pipe'],
      ['ignore', 'pipe', 'pipe'],
    ]);
    expect(readFileSync(trace, 'utf8')).not.toContain('older ocg prose');
    expect(readFileSync(trace, 'utf8')).toMatch(/start --json \S+ --session \S+\n$/);
    expect(records()).toMatchObject([{ type: 'started', note: 'provenance not forwarded' }]);
  });

  it('refuses when the runtime rejects the plain start too', async () => {
    runtime(
      `case "$*" in *--delegation*) echo "unknown flag" >&2; exit 2;; esac
echo "usage: older ocg" >&2; exit 2`,
    );
    const result = await startAs(LEAD);
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_USAGE',
        fix: expect.stringContaining('Upgrade open-goal'),
        details: {
          runtimeCode: 'E_USAGE',
          runtimeExitCode: 2,
          runtimeStderr: 'unknown flag\nusage: older ocg\n',
        },
      },
    });
    expect(harnessSessions()).toHaveLength(2);
    expect(records()).toMatchObject([{ type: 'refused', code: 'E_USAGE' }]);
  });

  it('returns the runtime stderr with a triage refusal and says where the findings are', async () => {
    runtime(
      `echo "triage detail" >&2
echo '{"ok":false,"code":"E_TRIAGE","reason":"Existing goal \\"other\\" covers this work"}'; exit 1`,
    );
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: {
        code: 'E_TRIAGE',
        message: expect.stringContaining('other'),
        fix: expect.stringMatching(/error\.details\.runtimeStderr.*ocg status --json <other-slug>/),
        details: {
          runtimeCode: 'E_TRIAGE',
          runtimeExitCode: 1,
          runtimeStderr: 'triage detail\n',
        },
      },
    });
  });

  it('keeps the last 8 KiB of a crashed runtime stderr and marks the cut', async () => {
    runtime(
      `i=0; while [ $i -lt 1000 ]; do echo "line $i é padding" >&2; i=$((i+1)); done
echo "fatal: the cause" >&2; exit 70`,
    );
    const result = await startAs(LEAD);
    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_RUNTIME_FAILED',
        details: {
          runtimeCode: null,
          runtimeExitCode: 70,
          runtimeStderr: expect.stringMatching(
            /^\[truncated to the last 8192 bytes\]\n[\s\S]*fatal: the cause\n$/,
          ),
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('line 0 ');
  });

  it('records a goal that changed during the launch review', async () => {
    vi.mocked(process.stderr.write).mockImplementation(() => {
      appendFileSync(path, '\n# edited\n');
      return true;
    });
    expect(await startAs(LEAD)).toMatchObject({ success: false, error: { code: 'E_LOCK' } });
    expect(readFileSync(trace, 'utf8')).not.toContain('--session');
    expect(records()).toMatchObject([
      { type: 'refused', code: 'E_LOCK', harnessSessionId: HARNESS, actor: { sessionId: LEAD } },
    ]);
  });

  it('records a runtime refusal through the journal it already holds', async () => {
    runtime(
      `/bin/mv .cleo/audit/goal-start.jsonl moved
echo '{"ok":false,"code":"E_GOAL_LIVE","reason":"Already running"}'; exit 1`,
    );
    expect(await startAs(LEAD)).toMatchObject({ error: { code: 'E_GOAL_LIVE' } });
    expect(existsSync(journal)).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'moved'), 'utf8'))).toMatchObject({
      type: 'refused',
      code: 'E_GOAL_LIVE',
    });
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
    expect(records()).toMatchObject([{ type: 'refused', code: 'E_STATE_CORRUPT' }]);
  });

  it('keeps the runtime refusal code and reason, and records the refusal', async () => {
    runtime(`echo '{"ok":false,"code":"E_GOAL_LIVE","reason":"Already running"}'; exit 1`);
    expect(await startAs(LEAD)).toMatchObject({
      success: false,
      error: {
        code: 'E_GOAL_LIVE',
        message: 'Already running',
        fix: expect.stringContaining(`cleo goal close ${slug} --outcome <file>`),
      },
    });
    expect(records()).toEqual([
      {
        timestamp: expect.stringMatching(/^\d{4}-/),
        type: 'refused',
        slug,
        actor: { sessionId: LEAD, role: 'lead' },
        harnessSessionId: HARNESS,
        code: 'E_GOAL_LIVE',
        reason: 'Already running',
      },
    ]);
  });

  it.each([
    ['started!', null],
    [JSON.stringify({ ...receipt, harness: 'unknown' }), 'r1'],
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
