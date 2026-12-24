/**
 * Lead crash checkpoints (T15649, design slice 6).
 * Proves transactional intent, throttled refresh, durable recovery and age,
 * plus last-known-good external facts after a probe failure.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleoWorkspaceSubpathAliases } from '../../../../../vitest-workspace-resolver.js';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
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

const HEAD = 'a'.repeat(40);
const LEAD = 'ses_20261224000000_lead00';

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
        intent: { savedNextAction: 'Merge PR #430', blockers: ['review pending'] },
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
    await bindTestSession(env, 'ses_20261224000000_worker');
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
