/**
 * Lead crash checkpoints (T15649, design slice 6).
 * Proves transactional intent, throttled refresh, durable recovery and age,
 * plus last-known-good external facts after a probe failure.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleoWorkspaceSubpathAliases } from '../../../../../vitest-workspace-resolver.js';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { leadRecordsDir } from '../../orchestrate/lead-records-dir.js';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession, getSession, updateSession } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { setClaimClock } from '../../store/task-claim.js';
import { heartbeatProjectSession } from '../../task-work/claims.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { updateTask } from '../../tasks/update.js';
import { registerBackgroundJob } from '../background-jobs.js';
import {
  LEAD_CHECKPOINT_KEY,
  LEAD_CHECKPOINT_THROTTLE_MS,
  type LeadCrashCheckpoint,
  readLeadCrashCheckpoint,
  refreshLeadCrashCheckpoint,
} from '../lead-checkpoint.js';
import { computeResumeSummary, readResumeLead } from '../resume-board.js';
import { isLeadIncumbent } from '../resume-lead.js';

const HEAD = 'a'.repeat(40);
const LEAD = 'ses_20261224000000_lead00';
const NEXT_LEAD = 'ses_20261224000001_lead01';
const WORKER = 'ses_20261224000000_worker';

async function checkpointChildBundle(root: string): Promise<string> {
  const repository = resolve(import.meta.dirname, '../../../../../');
  const outfile = join(root, 'checkpoint-child.mjs');
  const sourceResolver = cleoWorkspaceSubpathAliases()[0]!;
  const { build } = await import('esbuild');
  await build({
    stdin: {
      contents: `
        import { updateTask } from './packages/core/src/tasks/update.ts';
        import { readLeadCrashCheckpoint, refreshLeadCrashCheckpoint } from './packages/core/src/sessions/lead-checkpoint.ts';
        const root = process.argv[2];
        const mode = process.argv[3];
        if (mode === 'seed') {
          await updateTask({ taskId: 'T1', notes: 'Merge PR #430', checkpointPr: 430, checkpointBlockers: ['review pending'] }, root);
          const initial = await readLeadCrashCheckpoint(root);
          if (!initial) throw new Error('child checkpoint was not saved');
          const started = Date.parse(initial.at);
          const externalAt = started + 61000;
          await refreshLeadCrashCheckpoint(root, ${JSON.stringify(LEAD)}, {
            external: true,
            force: true,
            nowMs: externalAt,
            reader: {
              readPrHeads: async () => [{ number: 430, headRefOid: ${JSON.stringify(HEAD)} }],
              readMail: async () => [{ id: '01MAIL', from: 'reviewer', subject: 'Review requested' }],
            },
          });
          process.stdout.write('CHECKPOINT_READY:' + JSON.stringify({ started, externalAt }) + '\\n');
          setInterval(() => {}, 1000);
        } else {
          const checkpoint = await readLeadCrashCheckpoint(root, Number(process.argv[4]));
          process.stdout.write('CHECKPOINT_READ:' + JSON.stringify(checkpoint) + '\\n');
          process.exit(0);
        }
      `,
      resolveDir: repository,
      sourcefile: 'lead-checkpoint-child.ts',
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
    plugins: [
      {
        name: 'workspace-source-fixture',
        setup(builder) {
          builder.onResolve({ filter: /^@cleocode\// }, (args) => {
            const mapped = sourceResolver.customResolver(args.path);
            const bare = join(
              repository,
              'packages',
              args.path.slice('@cleocode/'.length),
              'src/index.ts',
            );
            const path = mapped ?? (existsSync(bare) ? bare : undefined);
            if (path) return { path };
          });
          builder.onResolve({ filter: /^[^./]/ }, async (args) => {
            if (args.pluginData === true) return;
            if (args.path.startsWith('node:')) return { path: args.path, external: true };
            const resolved = await builder.resolve(args.path, {
              kind: args.kind,
              resolveDir: args.resolveDir,
              pluginData: true,
            });
            return { ...resolved, external: true };
          });
          builder.onLoad({ filter: /\.ts$/ }, async (args) => ({
            contents: (await readFile(args.path, 'utf8')).replaceAll(
              'import.meta.url',
              JSON.stringify(pathToFileURL(args.path).href),
            ),
            loader: 'ts',
          }));
        },
      },
    ],
  });
  return outfile;
}

describe('lead crash checkpoint (T15649)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    await bindTestSession(env, LEAD);
    const { projectId } = JSON.parse(
      readFileSync(join(env.cleoDir, 'project-info.json'), 'utf8'),
    ) as { projectId: string };
    writeFileSync(
      join(env.cleoDir, 'project.json'),
      formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Checkpoint fixture' }),
    );
    writeProjectResumeAnchors(env.tempDir, projectId, {
      schemaVersion: 1,
      projectId,
      rootTaskIds: ['T2'],
      source: { kind: 'task', id: 'T2' },
      continuation: { kind: 'task', id: 'T1' },
    });
    await seedTasks(env.accessor, [
      { id: 'T1', title: 'Continuation', status: 'pending' },
      { id: 'T2', title: 'PR root', status: 'pending' },
      { id: 'T3', title: 'Claimed worker task', status: 'pending', notes: ['worker progress'] },
    ]);
    const link = await linkTaskPr(
      env.tempDir,
      { taskId: 'T2', prNumber: 430 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    await updateTask(
      {
        taskId: 'T2',
        notes: JSON.stringify({
          openPRs: [{ number: 430, head: HEAD, receiptId: link.id }],
        }),
      },
      env.tempDir,
      env.accessor,
    );
    await env.accessor.updateTaskFields('T3', {
      claimedBySession: 'ses_worker',
      claimedByAgent: 'agent-worker',
      claimedAt: '2026-12-24T00:00:00.000Z',
      leaseExpiresAt: '2026-12-24T01:00:00.000Z',
    });
    await recordWorker(
      {
        taskId: 'T3',
        instanceId: 'worker-instance',
        agentId: 'agent-worker',
        provider: 'test-provider',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: 'fixture-lead',
        sessionId: 'ses_worker',
      },
      env.tempDir,
    );
    await registerBackgroundJob(env.tempDir, {
      command: 'run watcher --token secret',
      purpose: 'watch merges',
      restartHint: 'restart watcher --token secret',
      sessionId: LEAD,
    });
  });

  afterEach(async () => {
    setClaimClock(null);
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('commits intent atomically and a fresh reader recovers every seeded item with its age', async () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('fixture store is not open');
    db.exec(`CREATE TEMP TRIGGER reject_lead_checkpoint
      BEFORE INSERT ON tasks_schema_meta WHEN NEW.key = 'lead_checkpoint'
      BEGIN SELECT RAISE(ABORT, 'injected checkpoint failure'); END`);
    const before = await env.accessor.loadSingleTask('T1');
    await expect(
      updateTask(
        {
          taskId: 'T1',
          notes: 'Merge PR #430',
          checkpointPr: 430,
          checkpointBlockers: ['review pending'],
        },
        env.tempDir,
        env.accessor,
      ),
    ).rejects.toThrow('Failed query');
    expect((await env.accessor.loadSingleTask('T1'))?.notes).toEqual(before?.notes);
    expect(await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY)).toBeNull();
    db.exec('DROP TRIGGER reject_lead_checkpoint');

    await updateTask(
      {
        taskId: 'T1',
        notes: 'Merge PR #430',
        checkpointPr: 430,
        checkpointBlockers: ['review pending'],
      },
      env.tempDir,
      env.accessor,
    );
    const initial = await readLeadCrashCheckpoint(env.tempDir);
    if (!initial) throw new Error('initial checkpoint was not saved');
    const startedAt = Date.parse(initial.at);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { nowMs: startedAt + 1000 })).toBe(
      'throttled',
    );
    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        nowMs: startedAt + LEAD_CHECKPOINT_THROTTLE_MS,
      }),
    ).toBe('refreshed');

    const bundle = await checkpointChildBundle(env.tempDir);
    const childEnv = {
      ...process.env,
      CLEO_SESSION_ID: LEAD,
      CLEO_AGENT_ROLE: 'lead',
      CLEO_DIR: env.cleoDir,
      CLEO_HOME: join(env.tempDir, '.cleo-home'),
      CLEO_AGENTMBX_DISABLE: '1',
    };
    const lead = spawn(process.execPath, [bundle, env.tempDir, 'seed'], {
      cwd: env.tempDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let leadOut = '';
    let leadError = '';
    lead.stderr.on('data', (chunk: Buffer) => {
      leadError += chunk.toString();
    });
    const leadExited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => lead.once('exit', (code, signal) => resolveExit({ code, signal })),
    );
    const ready = new Promise<{ started: number; externalAt: number }>((resolveReady, reject) => {
      lead.stdout.on('data', (chunk: Buffer) => {
        leadOut += chunk.toString();
        const match = leadOut.match(/CHECKPOINT_READY:(\{.*\})/);
        if (match?.[1])
          resolveReady(JSON.parse(match[1]) as { started: number; externalAt: number });
      });
      lead.once('exit', (code) =>
        reject(new Error(`lead exited before readiness (${code}): ${leadError}`)),
      );
    });
    const { started, externalAt } = await ready;
    lead.kill('SIGKILL');
    expect(await leadExited).toMatchObject({ signal: 'SIGKILL' });

    const recoveredAt = externalAt + 7 * 60_000;
    const fresh = spawnSync(process.execPath, [bundle, env.tempDir, 'read', String(recoveredAt)], {
      cwd: env.tempDir,
      env: { ...childEnv, CLEO_SESSION_ID: 'ses_successor' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(fresh.status, fresh.stderr).toBe(0);
    const recoveredJson = fresh.stdout.match(/CHECKPOINT_READ:(\{.*\})/)?.[1];
    if (!recoveredJson) throw new Error(`fresh reader returned no checkpoint: ${fresh.stdout}`);
    const recovered = JSON.parse(recoveredJson) as NonNullable<
      Awaited<ReturnType<typeof readLeadCrashCheckpoint>>
    >;
    setClaimClock(() => recoveredAt);
    const mail = [{ id: '01MAIL', from: 'reviewer', subject: 'Review requested' }];
    const openPrHeads = [{ number: 430, headRefOid: HEAD }];
    expect(recovered).toMatchObject({
      sessionId: LEAD,
      taskId: 'T1',
      intent: { savedNextAction: 'Merge PR #430', blockers: ['review pending'] },
      tasks: [
        {
          id: 'T3',
          sessionId: 'ses_worker',
          agentId: 'agent-worker',
          latestNote: 'worker progress',
        },
      ],
      prs: [{ taskId: 'T2', number: 430, headSha: HEAD }],
      workers: [{ taskId: 'T3', agentId: 'agent-worker' }],
      jobs: [{ purpose: 'watch merges', state: 'unknown' }],
      mail,
      openPrHeads,
      ageMinutes: 7,
      ageText: 'the last checkpoint was 7 minutes old',
      externalAgeMinutes: 7,
    });
    expect(recovered?.jobs[0]?.command).not.toContain('secret');
    expect(recovered?.jobs[0]?.restartHint).not.toContain('secret');
    expect(recovered.expansion).toMatchObject({
      tasks: 'cleo list --field /data/tasks',
      workers: 'cleo session board --workers',
      jobs: 'cleo session job list',
      mail: expect.stringContaining('agentmbx inbox'),
    });
    expect(Buffer.byteLength(JSON.stringify(recovered))).toBeLessThanOrEqual(8192);
    expect((await readResumeLead(env.tempDir, false)).checkpointAge).toMatchObject({
      minutes: 7,
      text: 'the last checkpoint was 7 minutes old',
      externalMinutes: 7,
      recovery: {
        read: 'cleo session board --lead --crash-checkpoint',
        intent: { shownAt: '/handoff/data' },
        tasks: ['T3'],
        prs: [430],
        mail,
      },
    });
    expect((await computeResumeSummary(env.tempDir)).leadCheckpoint).toMatchObject({
      minutes: 7,
      text: 'the last checkpoint was 7 minutes old',
      recovery: { intent: { savedNextAction: 'Merge PR #430' }, mail },
    });

    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        external: true,
        force: true,
        nowMs: started + 8 * 60_000,
        reader: { readPrHeads: async () => null, readMail: async () => null },
      }),
    ).toBe('refreshed');
    const fallback = await readLeadCrashCheckpoint(env.tempDir);
    expect(fallback).toMatchObject({
      mail,
      openPrHeads,
      externalAt: new Date(externalAt).toISOString(),
      warnings: expect.arrayContaining([
        expect.stringContaining('external PRs: probe failed'),
        expect.stringContaining('mail: probe failed'),
      ]),
    });
  }, 30_000);

  it('seeds on the first ordinary lead mutation without inventing intent', async () => {
    await updateTask({ taskId: 'T1', notes: 'ordinary lead mutation' }, env.tempDir, env.accessor);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      taskId: null,
      intent: null,
      tasks: [{ id: 'T3', latestNote: 'worker progress' }],
      prs: [{ number: 430 }],
    });
  });

  it('refuses a worker checkpoint that would replace the lead and keeps its mail', async () => {
    await updateTask(
      {
        taskId: 'T1',
        notes: 'Merge PR #430',
        checkpointPr: 430,
        checkpointBlockers: ['review pending'],
      },
      env.tempDir,
      env.accessor,
    );
    const mail = [{ id: '01LEADMAIL', from: 'owner', subject: 'Keep this context' }];
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
      external: true,
      force: true,
      reader: { readPrHeads: async () => [], readMail: async () => mail },
    });
    await bindTestSession(env, WORKER);
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    await expect(
      updateTask(
        { taskId: 'T1', notes: 'Worker replacement', checkpointPr: 430 },
        env.tempDir,
        env.accessor,
      ),
    ).rejects.toMatchObject({
      codeName: 'E_LEAD_SEAT_REQUIRED',
      fix: expect.stringContaining('cleo session board --lead'),
    });
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
      mail,
    });
  });

  const saveAction = (notes = 'Merge PR #430') =>
    updateTask(
      { taskId: 'T1', notes, checkpointPr: 430, checkpointBlockers: ['review pending'] },
      env.tempDir,
      env.accessor,
    );
  const bindProcess = (sessionId: string, key: string) =>
    bindTerminalToSession(sessionId, env.tempDir, [{ key, source: 'process', kind: 'harness' }]);

  it.each([
    ['a declared worker', 'worker'],
    ['a session with no lead mark', undefined],
  ])('%s cannot take an empty seat, keeps its note, and the real lead still can', async (_l, role) => {
    await bindTestSession(env, WORKER);
    vi.stubEnv('CLEO_AGENT_ROLE', role);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    await expect(saveAction('Worker action')).rejects.toMatchObject({
      codeName: 'E_LEAD_SEAT_REQUIRED',
      fix: expect.stringContaining(`cleo session show ${WORKER}`),
      details: { noteKeptIn: WORKER, holderSessionId: null },
    });
    expect((await getSession(WORKER, env.tempDir))?.notes?.join()).toContain('Worker action');
    expect(await refreshLeadCrashCheckpoint(env.tempDir, WORKER)).toBe('not-lead');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();

    vi.stubEnv('CLEO_SESSION_ID', LEAD);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    await saveAction();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
    });
  });

  it('refuses the next lead while the holder may live, and keeps the refused note', async () => {
    await saveAction();
    await bindTestSession(env, NEXT_LEAD);
    // No recorded process: unknown liveness is never proof of death.
    await expect(saveAction('Successor action')).rejects.toMatchObject({
      codeName: 'E_LEAD_SEAT_REQUIRED',
      details: { holderSessionId: LEAD, noteKeptIn: NEXT_LEAD },
    });
    expect((await getSession(NEXT_LEAD, env.tempDir))?.notes?.join()).toContain('Successor action');
    expect(await refreshLeadCrashCheckpoint(env.tempDir, NEXT_LEAD)).toBe('seat-held');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
    });
  });

  it.each([
    'session-ended',
    'process-dead',
  ] as const)('passes the seat to the next lead (%s) with a receipt and the old checkpoint', async (reason) => {
    await saveAction();
    if (reason === 'session-ended')
      await updateSession(
        LEAD,
        { status: 'ended', endedAt: new Date().toISOString() },
        env.tempDir,
      );
    else await bindProcess(LEAD, 'harness:claude:999999999@gone');
    await bindTestSession(env, NEXT_LEAD);
    await saveAction('Deploy after #430');
    const receipt = { from: LEAD, to: NEXT_LEAD, reason, at: expect.any(String) };
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: NEXT_LEAD,
      intent: { savedNextAction: 'Deploy after #430' },
      transfer: receipt,
      expansion: { previous: 'cleo session board --lead --crash-checkpoint --cursor previous' },
    });
    expect(await readLeadCrashCheckpoint(env.tempDir, Date.now(), true)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
    });
    // The receipt outlives the new holder's own saves.
    await saveAction('Next step');
    expect((await readLeadCrashCheckpoint(env.tempDir))?.transfer).toMatchObject(receipt);
  });

  it('an automatic refresh transfers a freed seat without losing the saved intent', async () => {
    await saveAction();
    await updateSession(LEAD, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    await bindTestSession(env, NEXT_LEAD);
    await heartbeatProjectSession(env.tempDir, NEXT_LEAD);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: NEXT_LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
      transfer: { from: LEAD, to: NEXT_LEAD, reason: 'session-ended' },
    });
    expect(await readLeadCrashCheckpoint(env.tempDir, Date.now(), true)).toMatchObject({
      sessionId: LEAD,
    });
  });

  it('takes the lead role from the lead record when the env var is missing', async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD)).toBe('not-lead');
    mkdirSync(leadRecordsDir(env.tempDir), { recursive: true });
    writeLeadRecord(env.tempDir, {
      epicId: 'T9',
      processes: [],
      mode: 'interactive',
      cleoSessionId: LEAD,
      providerSessionId: 'provider-lead',
      providerCli: 'claude',
      mailbox: null,
      tempDir: null,
      startedAt: new Date().toISOString(),
    });
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD)).toBe('refreshed');
  });

  it('counts only the live local AgentMBX incumbent as lead', async () => {
    const { id } = JSON.parse(readFileSync(join(env.cleoDir, 'project.json'), 'utf8')) as {
      id: string;
    };
    const live = { authoritative: true, scope: 'native', session: { session_id: 'mine' } };
    const reply = { key: id, state: 'live', liveness: live };
    const check = (value: object, caller = 'mine') =>
      isLeadIncumbent(env.tempDir, caller, async () => ({
        missing: false,
        exitCode: 0,
        stdout: JSON.stringify(value),
        stderr: '',
      }));
    expect(await check(reply)).toBe(true);
    expect(await check(reply, 'someone-else')).toBe(false);
    expect(await check({ ...reply, state: 'stale' })).toBe(false);
    expect(await check({ ...reply, key: 'other-project' })).toBe(false);
    expect(await check({ ...reply, liveness: { ...live, scope: 'peer' } })).toBe(false);
  });

  it('saves a claim made 15 s in, and a throttled note by the next turn end', async () => {
    await saveAction();
    const start = Date.parse((await readLeadCrashCheckpoint(env.tempDir))!.at);
    const reader = { readPrHeads: async () => [], readMail: async () => [] };
    const turnEnd = (nowMs: number) =>
      refreshLeadCrashCheckpoint(env.tempDir, LEAD, { external: true, nowMs, reader });
    expect(await turnEnd(start + 1000)).toBe('refreshed');

    await env.accessor.updateTaskFields('T2', {
      claimedBySession: LEAD,
      claimedByAgent: 'lead',
      claimedAt: new Date(start + 15_000).toISOString(),
      leaseExpiresAt: new Date(start + 3_600_000).toISOString(),
    });
    await heartbeatProjectSession(env.tempDir, LEAD, start + 15_000);
    const claimed = await readLeadCrashCheckpoint(env.tempDir);
    expect(claimed?.tasks.map((task) => task.id)).toContain('T2');
    expect(claimed?.externalAt).toBe(new Date(start + 1000).toISOString());

    await updateTask({ taskId: 'T3', notes: 'late progress' }, env.tempDir, env.accessor);
    await heartbeatProjectSession(env.tempDir, LEAD, start + 20_000);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ dirty: true });
    // Inside both throttles: only the dirty mark lets this turn end write.
    expect(await turnEnd(start + 25_000)).toBe('refreshed');
    const saved = await readLeadCrashCheckpoint(env.tempDir);
    expect(saved?.dirty).toBeUndefined();
    expect(saved?.tasks.find((task) => task.id === 'T3')?.latestNote).toContain('late progress');
    expect(await turnEnd(start + 26_000)).toBe('throttled');
  });

  it('saves a claim skipped on a store lock at the next turn end', async () => {
    await saveAction();
    const start = Date.parse((await readLeadCrashCheckpoint(env.tempDir))!.at);
    const reader = { readPrHeads: async () => [], readMail: async () => [] };
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
      external: true,
      nowMs: start + 1000,
      reader,
    });
    await env.accessor.updateTaskFields('T2', {
      claimedBySession: LEAD,
      claimedByAgent: 'lead',
      claimedAt: new Date(start + 15_000).toISOString(),
      leaseExpiresAt: new Date(start + 3_600_000).toISOString(),
    });
    const competing = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
    competing.exec('BEGIN IMMEDIATE');
    try {
      expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { nowMs: start + 15_000 })).toBe(
        'locked',
      );
    } finally {
      competing.exec('ROLLBACK');
      competing.close();
    }
    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        external: true,
        nowMs: start + 20_000,
        reader,
      }),
    ).toBe('refreshed');
    expect((await readLeadCrashCheckpoint(env.tempDir))?.tasks.map((task) => task.id)).toContain(
      'T2',
    );
  });

  it.each([
    40, 3600,
  ])('shows a %i-character action once and never displaces the handoff or cursor', async (length) => {
    await saveAction('x'.repeat(length));
    const board = await readResumeLead(env.tempDir, false);
    const checkpoint = await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY);
    getNativeTasksDb(env.tempDir)!
      .prepare('DELETE FROM tasks_schema_meta WHERE key = ?')
      .run(LEAD_CHECKPOINT_KEY);
    const without = await readResumeLead(env.tempDir, false);
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_KEY, checkpoint);
    const { checkpointAge, ...rest } = { checkpointAge: undefined, ...board };
    expect(rest).toEqual(without);
    expect(board.handoff.success).toBe(true);
    expect(board.recheckCursor).toMatch(/^lead\./);
    expect(JSON.stringify(checkpointAge) ?? '').not.toContain('x'.repeat(40));
    if (length === 40)
      expect(checkpointAge).toMatchObject({ recovery: { intent: { shownAt: '/handoff/data' } } });
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThanOrEqual(8192);
  });

  it('keeps the expanded full read within its byte limit with every optional field', async () => {
    vi.stubEnv('CLEO_LEAD_MAILBOX', 'm'.repeat(128));
    await saveAction('x'.repeat(3000));
    await updateSession(LEAD, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    await bindTestSession(env, NEXT_LEAD);
    const mail = Array.from({ length: 200 }, (_, i) => ({
      id: `01MAIL${i}`,
      from: 'reviewer',
      subject: 'Review requested',
    }));
    // The omitted note must not make later refreshes look superseded.
    expect(
      await refreshLeadCrashCheckpoint(env.tempDir, NEXT_LEAD, {
        external: true,
        reader: { readPrHeads: async () => [], readMail: async () => mail },
      }),
    ).toBe('refreshed');
    const full = await readLeadCrashCheckpoint(env.tempDir, Date.now() + 400 * 86_400_000);
    expect(full?.omitted.mail).toBeGreaterThan(0);
    expect(full?.expansion).toMatchObject({
      previous: expect.any(String),
      note: expect.any(String),
    });
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
  });

  it('T15702 charges the action once, so the refused lengths now save and stay on the board', async () => {
    for (const length of [3814, 3815, 4158]) {
      const action = 'Check PR #430. '.padEnd(length, 'x');
      await saveAction(action);
      const board = await readResumeLead(env.tempDir, false);
      expect(board.handoff).toMatchObject({ success: true, data: { savedNextAction: action } });
      expect(board.recheckCursor).toMatch(/^lead\./);
      expect((await readLeadCrashCheckpoint(env.tempDir))?.intent?.savedNextAction).toBe(action);
    }
  });

  it('T15702 refuses one byte over the limit by size, and shows the largest action in full', async () => {
    const notesOf = async () => (await env.accessor.loadSingleTask('T1'))?.notes ?? [];
    await saveAction('x');
    const stored = (await notesOf()).at(-1);
    const largest = 5120 - Buffer.byteLength(JSON.stringify(stored)) + 1;
    await saveAction('x'.repeat(largest));
    const board = await readResumeLead(env.tempDir, false);
    expect(board.handoff).toMatchObject({
      success: true,
      data: { savedNextAction: 'x'.repeat(largest) },
    });
    expect(board.recheckCursor).toMatch(/^lead\./);
    const before = await notesOf();
    await expect(saveAction('x'.repeat(largest + 1))).rejects.toMatchObject({
      codeName: 'E_CHECKPOINT_TOO_LARGE',
      message: expect.stringContaining('5121 bytes and the limit is 5120'),
      fix: expect.stringMatching(/cleo update T2 --note.*UTC time.*--blocker for every hold/),
      details: { bytes: 5121, limitBytes: 5120 },
    });
    expect(await notesOf()).toEqual(before);

    // The advice works: context on the root, then an exact pointer and the holds.
    const { task } = await updateTask(
      { taskId: 'T2', notes: 'Full context. ' + 'x'.repeat(largest) },
      env.tempDir,
      env.accessor,
    );
    const at = task.notes?.at(-1)?.slice(0, 23);
    const pointer = `Merge PR #430. Full context: T2 at ${at}.`;
    await saveAction(pointer);
    expect((await readResumeLead(env.tempDir, false)).handoff).toMatchObject({
      success: true,
      data: { savedNextAction: pointer, blockers: ['review pending'] },
    });
  });

  it('T15702 binds one of several open links and names them when the PR is not linked', async () => {
    for (const prNumber of [431, 432])
      await linkTaskPr(
        env.tempDir,
        { taskId: 'T2', prNumber },
        { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
      );
    await saveAction('Merge PR #430');
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent?.savedNextAction).toBe(
      'Merge PR #430',
    );
    const refused = updateTask(
      { taskId: 'T1', notes: 'Merge PR #433', checkpointPr: 433 },
      env.tempDir,
      env.accessor,
    );
    await expect(refused).rejects.toMatchObject({
      message: expect.stringMatching(/(?=.*#430 on T2)(?=.*#431 on T2)(?=.*#432 on T2)/),
      fix: expect.stringContaining('cleo review link 433 --task T2'),
    });
  });

  it('skips a contended refresh without waiting for the competing write lock', async () => {
    await updateTask(
      { taskId: 'T1', notes: 'Merge PR #430', checkpointPr: 430 },
      env.tempDir,
      env.accessor,
    );
    const competing = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
    competing.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { force: true })).toBe('locked');
      expect(Date.now() - started).toBeLessThan(1000);
      expect((await readLeadCrashCheckpoint(env.tempDir))?.intent?.savedNextAction).toBe(
        'Merge PR #430',
      );
    } finally {
      competing.exec('ROLLBACK');
      competing.close();
    }
  });

  it('keeps the existing board-size action limit with a typed omitted-note marker', async () => {
    const action = 'x'.repeat(3750);
    await updateTask({ taskId: 'T1', notes: action, checkpointPr: 430 }, env.tempDir, env.accessor);
    const checkpoint = await readLeadCrashCheckpoint(env.tempDir);
    expect(checkpoint?.intent).toMatchObject({
      note: null,
      noteOmitted: true,
      savedNextAction: action,
    });
    expect(checkpoint?.tasks).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(checkpoint))).toBeLessThanOrEqual(8192);
  });

  it('a delayed refresh cannot overwrite newer transactional intent', async () => {
    const save = (notes: string) =>
      updateTask(
        { taskId: 'T1', notes, checkpointPr: 430, checkpointBlockers: ['review pending'] },
        env.tempDir,
        env.accessor,
      );
    await save('Merge PR #430');
    let notifyStarted: () => void = () => undefined;
    const mailStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    let finishMail: (mail: LeadCrashCheckpoint['mail']) => void = () => undefined;
    const pendingMail = new Promise<LeadCrashCheckpoint['mail']>((resolve) => {
      finishMail = resolve;
    });
    const refreshing = refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
      external: true,
      force: true,
      reader: {
        readPrHeads: async () => null,
        readMail: async () => {
          notifyStarted();
          return pendingMail;
        },
      },
    });
    await mailStarted;
    await save('Recheck PR #430');
    finishMail([]);
    expect(await refreshing).toBe('superseded');
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent.savedNextAction).toBe(
      'Recheck PR #430',
    );
  });
});
