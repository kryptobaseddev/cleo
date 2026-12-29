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
import { resolveGoalStartAuthority } from '../../goal/start-authority.js';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { leadRecordsDir } from '../../orchestrate/lead-records-dir.js';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { drainWarnings, takeWarningReceipt } from '../../output.js';
import { writeProjectResumeAnchors } from '../../project-info.js';
import { reapOrphanedServers } from '../../resources/supervised-server.js';
import { sessionStart, sessionStatus } from '../../session/engine-ops.js';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import { addLeadDirective } from '../../store/lead-directives.js';
import {
  bindTerminalToSession,
  getSession,
  resolveBoundSessionId,
  setSessionSpawnedBy,
  unbindSessionTerminals,
  updateSession,
} from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { setClaimClock } from '../../store/task-claim.js';
import { heartbeatLeadCheckpoint, heartbeatProjectSession } from '../../task-work/claims.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { updateTask } from '../../tasks/update.js';
import {
  holdBackgroundJob,
  listBackgroundJobs,
  registerBackgroundJob,
  releaseBackgroundJob,
  removeBackgroundJob,
} from '../background-jobs.js';
import { computeBriefing } from '../briefing.js';
import {
  isLeadSession,
  LEAD_CHECKPOINT_KEY,
  LEAD_CHECKPOINT_PREVIOUS_KEY,
  LEAD_CHECKPOINT_THROTTLE_MS,
  type LeadCrashCheckpoint,
  readDerivedLeadWork,
  readLeadCheckpointItems,
  readLeadCrashCheckpoint,
  refreshLeadCrashCheckpoint,
  takeLeadActionReminder,
  warnUnsavedWork,
} from '../lead-checkpoint.js';
import { startImplicitSession } from '../orphan-recovery.js';
import {
  computeLeadContinuity,
  computeResumeBoard,
  computeResumeSummary,
  readLeadCheckpointRecovery,
  readResumeLead,
} from '../resume-board.js';
import { TERMINAL_KEY_SOURCES } from '../terminal-identity.js';

const HEAD = 'a'.repeat(40);
const LEAD = 'ses_20261224000000_lead00';
const NEXT_LEAD = 'ses_20261224000001_lead01';
const WORKER = 'ses_20261224000000_worker';
const LEAD_HARNESS = 'harness-lead';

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
        } else if (mode === 'hold') {
          await updateTask({ taskId: 'T1', notes: 'STOP: no transfer' }, root);
          await updateTask({ taskId: 'T1', notes: 'Progress' }, root);
          process.stdout.write('CHECKPOINT_READY:{}\\n');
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

// Session start refreshes the user's global instruction files; a test never may.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi
    .fn()
    .mockResolvedValue({ status: 'skipped', stale: [], duplicates: [], updated: [] }),
}));

describe('lead crash checkpoint (T15649)', () => {
  let env: TestDbEnv;

  /** A real AgentMBX process answering that harness session `holder` leads this project. */
  const seat = (holder: string, delay = 0, leadState = 'live') => {
    const { id } = JSON.parse(readFileSync(join(env.cleoDir, 'project.json'), 'utf8')) as {
      id: string;
    };
    const state = {
      key: id,
      epoch: 1,
      state: leadState,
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
        session: { cli: 'claude', session_id: holder },
      },
    };
    const binary = join(env.tempDir, 'agentmbx');
    writeFileSync(
      binary,
      `#!/bin/sh\ntest "$1 $2" = 'lead state' || exit 9\n/bin/sleep ${delay}\necho '${JSON.stringify(state)}'\n`,
      { mode: 0o700 },
    );
    vi.stubEnv('CLEO_AGENTMBX_BIN', binary);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '0');
  };
  /** Act from `sessionId` inside harness session `harness`, with an optional declared role. */
  const actAs = (sessionId: string, harness: string, role?: string) => {
    vi.stubEnv('CLEO_SESSION_ID', sessionId);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', harness);
    vi.stubEnv('CLEO_AGENT_ROLE', role);
  };

  beforeEach(async () => {
    env = await createTestDb();
    for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', LEAD_HARNESS);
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
    seat(LEAD_HARNESS);
    // Checkpoint saves in both this process and the crash child read the open heads.
    const nodes = [430, 431, 432, 433].map((number) => ({ number, headRefOid: HEAD }));
    const pullRequests = { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes };
    writeFileSync(
      join(env.tempDir, 'gh'),
      `#!/bin/sh\necho '${JSON.stringify({ data: { repository: { id: 'repo', pullRequests } } })}'\n`,
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', env.tempDir + ':' + process.env.PATH);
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
    vi.restoreAllMocks();
    await env.cleanup();
  });

  it('T16200 prioritizes claimed checkouts without reading notes or probing paths twice', async () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('fixture store is not open');
    const sql = vi.spyOn(db, 'prepare');
    // The claimed checkout and main both fall outside the first eight registrations.
    const checkouts = Array.from({ length: 12 }, (_, i) => ({
      path: join(env.tempDir, `T${14 - i}`),
      taskId: `T${14 - i}`,
      branch: null,
      head: null,
    }));
    const main = { path: env.tempDir, taskId: null, branch: 'main', head: null };
    vi.spyOn(await import('../resume-git.js'), 'readResumeCheckouts').mockResolvedValue({
      checkouts: [...checkouts, main],
      byTask: new Map(),
    });
    const probe = vi
      .spyOn(await import('../../project-scope.js'), 'isGitLinkedCheckout')
      .mockImplementation((path) => path !== env.tempDir);
    drainWarnings();
    await warnUnsavedWork(env.tempDir);
    const warning = drainWarnings()?.find((w) => w.code === 'W_UNSAVED_WORK')?.message;
    expect(warning).toContain('13 of 13 checkouts');
    expect(warning).toContain(`${env.tempDir}, ${join(env.tempDir, 'T3')} (T3)`);
    const reads = sql.mock.calls
      .map(([query]) => query)
      .filter((q) => q.includes('claimed_by_session'));
    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toContain('notes_json');
    // Root resolution has its own probes outside the checkout scan.
    for (const { path } of checkouts) {
      expect(probe.mock.calls.filter(([dir]) => dir === path)).toHaveLength(1);
    }
  });

  it('T15778 names every changed PR and counts default-branch merges since the checkpoint', async () => {
    const moved = 'b'.repeat(40);
    const openPRs = [430, 431, 432, 433].map((number) => ({ number, head: HEAD }));
    await updateTask(
      { taskId: 'T2', notes: JSON.stringify({ openPRs }) },
      env.tempDir,
      env.accessor,
    );
    await updateTask(
      { taskId: 'T1', notes: 'Wait for PR #430', checkpointPr: 430 },
      env.tempDir,
      env.accessor,
    );
    const stored = await readLeadCrashCheckpoint(env.tempDir);
    expect(stored?.intent?.note).toContain('savedPrQueue');
    const nodes = [
      { number: 432, headRefOid: HEAD },
      { number: 433, headRefOid: moved },
    ];
    const gh = vi
      .spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh')
      .mockImplementation(async (args) =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              ...(args.includes('limit=100') && {
                pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
              }),
              p430: { number: 430, state: 'MERGED', headRefOid: HEAD },
              p431: { number: 431, state: 'CLOSED', headRefOid: HEAD },
              p432: { number: 432, state: 'OPEN', headRefOid: HEAD },
              p433: { number: 433, state: 'OPEN', headRefOid: moved },
            },
            search: { issueCount: 2 },
          },
        }),
      );
    const expected = {
      freshness: 'stale',
      prChanges: { merged: [430], closed: [431], headMoved: [433] },
    };
    vi.spyOn(await import('../../git/base-ref.js'), 'resolveDefaultBranchRef').mockReturnValue({
      mode: 'origin',
      ref: 'origin/trunk',
      fullRef: 'refs/remotes/origin/trunk',
      branch: 'trunk',
      reason: 'origin/HEAD',
    });
    const briefing = await computeBriefing(env.tempDir, { prs: true });
    expect(briefing.resume?.leadCheckpoint).toMatchObject({ ...expected, mergesToMainSince: 2 });
    expect(briefing.resume?.projectAnchors.continuation?.latestNote).toMatchObject({
      actionPrStatus: 'merged',
      handoffState: 'drifted',
      checkpoint: expected,
    });
    expect(gh).toHaveBeenCalledTimes(1);
    const query = gh.mock.calls[0]![0].join(' ');
    gh.mockClear();
    const resume = await computeLeadContinuity(env.tempDir, { mbx: false });
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gh.mock.calls[0]![0].join(' ')).toContain('statusCheckRollup');
    expect(resume?.checkpoint).toMatchObject({ ...expected, mergesToMainSince: 2 });
    expect(resume?.status).toBe('unconfirmed');
    expect(query).toContain(
      'repo:{owner}/{repo} is:pr is:merged base:trunk merged:>' +
        resume?.checkpoint.savedAt?.slice(0, 19) +
        'Z',
    );
    expect(query.match(/pullRequest\(number:/g)).toHaveLength(4);
    expect(query).toContain('headRefOid');
    expect((await readResumeLead(env.tempDir, false, true)).checkpointAge).toMatchObject(expected);
    gh.mockClear();
    const board = await computeResumeBoard(env.tempDir, {
      mbx: false,
      prs: true,
      readMergeQueue: async () => ({
        available: false,
        listing: 'live',
        prs: nodes.map(({ number, headRefOid }) => ({
          number,
          headSha: headRefOid,
          tasks: [],
          closes: [],
          review: null,
          action: 'retry',
          reason: 'checks unavailable',
        })),
      }),
    });
    expect(gh).toHaveBeenCalledTimes(1);
    const lookup = gh.mock.calls[0]![0].join(' ');
    expect(lookup).toContain('p430:pullRequest');
    expect(lookup).toContain('p431:pullRequest');
    expect(lookup).not.toMatch(/p432:|p433:|pullRequests|headRefOid|search/);
    expect(board.summary.leadCheckpoint).toMatchObject(expected);
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent).toEqual(stored?.intent);
  });

  it('T15778 keeps the matching queue but cannot prove freshness after a CI timeout', async () => {
    const nodes = [430, 431].map((number) => ({ number, headRefOid: HEAD }));
    const openPRs = nodes.map(({ number }) => ({ number, head: HEAD }));
    await updateTask(
      { taskId: 'T2', notes: JSON.stringify({ openPRs }) },
      env.tempDir,
      env.accessor,
    );
    await saveAction();
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
    const gh = vi
      .spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh')
      .mockImplementationOnce(async () => {
        controller.abort();
        throw new Error('timed out');
      })
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
              p430: { number: 430, state: 'OPEN' },
              p431: { number: 431, state: 'OPEN' },
            },
            search: { issueCount: 0 },
          },
        }),
      );
    const resume = await computeLeadContinuity(env.tempDir, { mbx: false });
    expect(gh).toHaveBeenCalledTimes(2);
    for (const [args] of gh.mock.calls) {
      const query = args.join(' ');
      expect(query).toContain('p431:pullRequest(number:431)');
      expect(query).toContain('search(query:$merged');
      expect(query).toContain('merged=repo:{owner}/{repo}');
    }
    expect(gh.mock.calls[1]![0].join(' ')).not.toContain('statusCheckRollup');
    expect(resume?.prs).toMatchObject({
      heads: nodes,
      savedQueue: 'matches',
      ci: { unknown: [430, 431] },
    });
    expect(resume?.checkpoint).toMatchObject({ freshness: 'unknown', mergesToMainSince: 0 });
  });

  it('T15778 reads queue heads and missing checkpoint states with one gh call on a cold board', async () => {
    await updateTask(
      {
        taskId: 'T1',
        notes: 'Wait for PR #430',
        checkpointPr: 430,
        checkpointBlockers: ['Wait for PR #431'],
      },
      env.tempDir,
      env.accessor,
    );
    const paths = await import('@cleocode/paths');
    vi.spyOn(paths, 'getCleoPlatformPaths').mockReturnValue({
      ...paths.getCleoPlatformPaths(),
      cache: env.tempDir,
    });
    const calls = join(env.tempDir, 'gh-calls');
    const node = {
      number: 430,
      headRefOid: HEAD,
      headRefName: 'topic',
      baseRefName: 'main',
      isCrossRepository: false,
      isDraft: false,
      body: 'Refs: T2 AC1',
      labels: { nodes: [] },
      files: { pageInfo: { hasNextPage: false }, nodes: [] },
    };
    const repository = {
      id: 'repo',
      pullRequests: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [node] },
      p430: { number: 430, state: 'OPEN' },
      p431: { number: 431, state: 'MERGED' },
    };
    writeFileSync(
      join(env.tempDir, 'gh'),
      `#!/bin/sh
echo "$*" >> "${calls}"
[ "$1 $2" = "api graphql" ] || exit 1
echo '${JSON.stringify({ data: { repository } })}'
`,
      { mode: 0o700 },
    );
    vi.stubEnv('PATH', env.tempDir + ':' + process.env.PATH);
    // Independent CI and migration checks run in a child after the listing.
    const child = await import('node:child_process');
    vi.doMock('node:child_process', () => ({
      ...child,
      fork: () => {
        throw new Error('checks offline');
      },
    }));
    try {
      const board = await computeResumeBoard(env.tempDir, { mbx: false, prs: true });
      expect(board.mergeQueue.prs).toMatchObject([
        { number: 430, headSha: HEAD, headRef: 'topic', tasks: ['T2'] },
      ]);
      expect(board.summary.leadCheckpoint).toMatchObject({
        freshness: 'stale',
        prChanges: { merged: [431] },
      });
      const reads = readFileSync(calls, 'utf8').trim().split('\n');
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain('pullRequests(');
      expect(reads[0]).toContain('p431:pullRequest(number:431){number state}');
    } finally {
      vi.doUnmock('node:child_process');
    }
  });

  it('T15778 ignores unrelated open heads and links, and checks PR blockers on task handoffs', async () => {
    await updateTask(
      { taskId: 'T2', notes: JSON.stringify({ openPRs: [] }) },
      env.tempDir,
      env.accessor,
    );
    await updateTask(
      {
        taskId: 'T1',
        notes: 'Pick up T2',
        checkpointTask: 'T2',
        checkpointBlockers: ['Wait for #431 and PR #432'],
      },
      env.tempDir,
      env.accessor,
    );
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
      external: true,
      force: true,
      reader: {
        readPrHeads: async () =>
          [430, 431, 432, 999].map((number) => ({ number, headRefOid: HEAD })),
        readMail: async () => [],
      },
    });
    const nodes = [431, 432].map((number) => ({ number, headRefOid: HEAD }));
    const gh = vi
      .spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh')
      .mockImplementation(async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
              p430: { number: 430, state: 'MERGED' },
              p999: { number: 999, state: 'CLOSED' },
            },
          },
        }),
      );
    const read = () => computeLeadContinuity(env.tempDir, { mbx: false });
    expect((await read())?.checkpoint).toMatchObject({ task: { id: 'T2' }, freshness: 'fresh' });
    const query = gh.mock.calls[0]![0].join(' ');
    expect(query).toContain('p431:');
    expect(query).toContain('p432:');
    expect(query).not.toMatch(/p430:|p999:/);
    nodes[0]!.headRefOid = 'b'.repeat(40);
    expect((await read())?.checkpoint).toMatchObject({
      freshness: 'stale',
      prChanges: { headMoved: [431] },
    });
    gh.mockClear();
    const board = await computeResumeBoard(env.tempDir, {
      mbx: false,
      prs: true,
      readMergeQueue: async () => ({
        available: true,
        listing: 'live',
        prs: nodes.map(({ number, headRefOid }) => ({
          number,
          headSha: headRefOid,
          tasks: [],
          closes: [],
          review: null,
          action: 'retry',
          reason: 'fixture',
        })),
      }),
    });
    expect(board.summary.leadCheckpoint).toMatchObject({
      freshness: 'stale',
      prChanges: { headMoved: [431] },
    });
    expect(gh).not.toHaveBeenCalled();
  });

  it('T15778 never calls an offline or skipped PR check fresh and distinguishes zero merges', async () => {
    const gh = vi
      .spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh')
      .mockRejectedValue(new Error('offline'));
    await updateTask(
      { taskId: 'T1', notes: 'Wait for PR #430', checkpointPr: 430 },
      env.tempDir,
      env.accessor,
    );
    expect(gh).toHaveBeenCalledTimes(1);
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent?.note).toContain(
      '"headsUnverified":true',
    );
    gh.mockClear();
    expect(
      (await computeLeadContinuity(env.tempDir, { mbx: false, prs: false }))?.checkpoint,
    ).toMatchObject({ freshness: 'unknown' });
    const briefing = await computeBriefing(env.tempDir);
    expect(briefing.resume?.leadCheckpoint?.freshness).toBe('unknown');
    const latest = briefing.resume?.projectAnchors.continuation?.latestNote;
    expect(latest?.text).toContain('Unverified PR #430');
    expect(latest?.handoffState).not.toBe('current');
    expect((await computeResumeSummary(env.tempDir)).leadCheckpoint?.freshness).toBe('unknown');
    expect(gh).not.toHaveBeenCalled();
    expect((await computeResumeSummary(env.tempDir, true)).leadCheckpoint).toMatchObject({
      freshness: 'unknown',
      mergesToMainSince: null,
    });
    expect((await computeLeadContinuity(env.tempDir, { mbx: false }))?.checkpoint).toMatchObject({
      freshness: 'unknown',
    });
    gh.mockResolvedValueOnce(
      JSON.stringify({
        data: { repository: { id: 'repo', p430: { number: 430, state: 'OPEN' } } },
      }),
    );
    expect((await computeResumeSummary(env.tempDir, true)).leadCheckpoint).toMatchObject({
      freshness: 'unknown',
      prChanges: { unknown: [430] },
      mergesToMainSince: null,
    });
    gh.mockResolvedValue(
      JSON.stringify({
        data: {
          repository: { id: 'repo', p430: { number: 430, state: 'OPEN', headRefOid: HEAD } },
          search: { issueCount: 0 },
        },
      }),
    );
    expect((await computeResumeSummary(env.tempDir, true)).leadCheckpoint).toMatchObject({
      freshness: 'fresh',
      mergesToMainSince: 0,
    });
  });

  it('T15816 preserves the separate queue and holds across a crash checkpoint refresh', async () => {
    const action = 'Review PR #430.';
    const later = '#431 at e6e427b4 after approval.';
    const hold = 'STOP: no deployment.';
    await updateTask(
      { taskId: 'T1', notes: `${action} Then ${later} Holds: ${hold}`, checkpointPr: 430 },
      env.tempDir,
      env.accessor,
    );
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { force: true });
    expect((await readLeadCrashCheckpoint(env.tempDir))?.intent).toMatchObject({
      savedNextAction: action,
      nextQueue: [{ prNumber: 431, head: 'e6e427b4', text: later }],
      blockers: [hold],
    });
    expect(await readResumeLead(env.tempDir, false)).toMatchObject({
      handoffState: 'held',
      handoff: { success: false },
      holds: { notes: [{ text: hold }] },
    });
  });

  it('T15688 keeps a STOP whose writer was killed, through every automatic checkpoint', async () => {
    const bundle = await checkpointChildBundle(env.tempDir);
    const writer = spawn(process.execPath, [bundle, env.tempDir, 'hold'], {
      cwd: env.tempDir,
      env: {
        ...process.env,
        CLEO_SESSION_ID: LEAD,
        CLEO_DIR: env.cleoDir,
        CLEO_HOME: join(env.tempDir, '.cleo-home'),
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise<NodeJS.Signals | null>((done) =>
      writer.once('exit', (_code, signal) => done(signal)),
    );
    await Promise.race([
      new Promise((ready) => writer.stdout.once('data', ready)),
      exited.then(() => Promise.reject(new Error('the writer exited before it was ready'))),
    ]);
    writer.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');

    const shown = async () =>
      expect(await readResumeLead(env.tempDir, false)).toMatchObject({
        standingHolds: { total: 1, notes: [{ taskId: 'T1', text: 'STOP: no transfer' }] },
      });
    await shown();
    // The hook and crash copies live beside the notes, so none of them retires a hold.
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { force: true });
    await heartbeatProjectSession(env.tempDir, LEAD);
    await shown();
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
      tasks: 'cleo session board --lead --crash-checkpoint --cursor tasks',
      prs: 'cleo review links',
      workers: 'cleo session board --lead --crash-checkpoint --cursor workers',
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

  it.each([
    'never saved',
    'automatic seed',
  ])('T15942 recovers attributable work without a saved action (%s)', async (mode) => {
    if (mode === 'automatic seed') await heartbeatProjectSession(env.tempDir, LEAD);
    const before = await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY);
    await updateTask({ taskId: 'T1', notes: 'Newest lead report' }, env.tempDir, env.accessor);
    actAs(NEXT_LEAD, 'successor');
    const lead = await readResumeLead(env.tempDir, false);
    const briefing = await computeBriefing(env.tempDir);
    const resume = await computeResumeBoard(env.tempDir, { mbx: false, prs: false });
    for (const view of [lead, briefing.resume, resume.summary]) {
      expect(JSON.stringify(view)).toContain('Newest lead report');
      expect(JSON.stringify(view)).toMatch(/derived.*unconfirmed/i);
      expect(JSON.stringify(view)).toContain('cleo session board --lead --crash-checkpoint');
    }
    expect(lead.leadTransfer.authorized).toBe(false);
    expect(lead.checkpointAge?.freshness).toBe('unknown');
    const facts = await readLeadCheckpointRecovery(env.tempDir);
    expect(facts).toMatchObject({
      source: 'derived',
      transferAuthorized: false,
      intent: null,
      tasks: [{ id: 'T3', sessionId: 'ses_worker', latestNote: 'worker progress' }],
      prs: [{ taskId: 'T2', number: 430, headSha: HEAD }],
      workers: [{ taskId: 'T3', sessionId: 'ses_worker' }],
      jobs: [{ purpose: 'watch merges' }],
    });
    expect(JSON.stringify(facts)).not.toContain('secret');
    expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(8192);
    expect(await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY)).toEqual(before);
  });

  it('T15942 a saved action retains its blockers while recovery shows newer claims', async () => {
    await saveAction();
    const stored = await readLeadCrashCheckpoint(env.tempDir);
    expect(stored?.tasks.map((task) => task.id)).not.toContain('T2');
    await env.accessor.updateTaskFields('T2', {
      claimedBySession: WORKER,
      claimedByAgent: 'another-worker',
      claimedAt: new Date().toISOString(),
      leaseExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const readAt = Date.now();
    const view = await readLeadCheckpointRecovery(env.tempDir);
    // The saved time must not date lists that were read just now.
    expect(Date.parse('listsReadAt' in view ? view.listsReadAt : '')).toBeGreaterThanOrEqual(
      readAt,
    );
    expect(view).toMatchObject({
      at: stored?.at,
      intent: { savedNextAction: 'Merge PR #430', blockers: ['review pending'] },
      tasks: expect.arrayContaining([expect.objectContaining({ id: 'T2', sessionId: WORKER })]),
    });
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(8192);
    expect((await readLeadCrashCheckpoint(env.tempDir))?.tasks).toEqual(stored?.tasks);
  });

  it('T16039 every checkpoint read follows the present hold and keeps the stored command', async () => {
    await saveAction();
    const stored = await env.accessor.getMetaValue<LeadCrashCheckpoint>(LEAD_CHECKPOINT_KEY);
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_PREVIOUS_KEY, stored);
    const id = stored?.jobs[0]?.id ?? '';
    const jobs = async () => {
      const now = await readLeadCrashCheckpoint(env.tempDir);
      const views = [
        now,
        await readDerivedLeadWork(env.tempDir, now),
        await readLeadCheckpointRecovery(env.tempDir),
        await readLeadCheckpointRecovery(env.tempDir, true),
      ];
      return views.map((view) => (view && 'jobs' in view ? view.jobs : undefined));
    };
    const plain = await jobs();
    for (const view of plain)
      expect(view).toMatchObject([
        {
          id,
          command: expect.any(String),
          restartHint: expect.stringContaining('restart watcher'),
        },
      ]);

    const hold = await holdBackgroundJob(env.tempDir, id, 'Wait for the owner');
    for (const view of await jobs()) {
      expect(view).toMatchObject([
        {
          id,
          purpose: 'watch merges',
          restartHold: hold,
          releaseCommand: `cleo session job release ${id} --hold-id ${hold.id}`,
        },
      ]);
      expect(JSON.stringify(view)).not.toMatch(/run watcher|restart watcher/);
    }
    expect(await env.accessor.getMetaValue(LEAD_CHECKPOINT_KEY)).toEqual(stored);

    await releaseBackgroundJob(env.tempDir, id, hold.id);
    expect(await jobs()).toEqual(plain);

    const registry = join(env.cleoDir, 'background-jobs.json');
    const saved = readFileSync(registry, 'utf8');
    writeFileSync(registry, '{not json');
    const unreadable = await jobs();
    writeFileSync(registry, saved);
    await removeBackgroundJob(env.tempDir, id);
    const [current, derived, recovery, previous] = await jobs();
    // The derived lists hold only what the registry has now.
    expect([derived, recovery]).toEqual([[], []]);
    for (const view of [...unreadable, current, previous]) {
      expect(view).toMatchObject([{ id, hold: 'hold unknown, check the job' }]);
      expect(JSON.stringify(view)).not.toMatch(/run watcher|restart watcher/);
    }
  });

  it('T16040 the stop note of a held server names the job, never its command line', async () => {
    const old = 'Supervised server stopped (ttl): node ./earlier-server: 1 min. Log: old.log';
    await updateTask({ taskId: 'T1', notes: old }, env.tempDir, env.accessor);
    // The derived task list holds claimed tasks only.
    await env.accessor.updateTaskFields('T1', {
      claimedBySession: LEAD,
      claimedByAgent: 'lead',
      claimedAt: '2026-12-24T00:00:00.000Z',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    });
    await saveAction();
    const logPath = join(env.cleoDir, 'server.log');
    const { id } = await registerBackgroundJob(env.tempDir, {
      command: 'node ./held-server --port 1',
      purpose: 'preview',
      restartHint: 'cleo run --class server -- node ./held-server --port 1',
      sessionId: LEAD,
      server: {
        argv: ['node', './held-server', '--port', '1'],
        cwd: env.tempDir,
        logPath,
        heapMb: 256,
        ceilingBytes: 1024 ** 3,
        idleMs: 60_000,
        ttlMs: 60_000,
        graceMs: 1,
        taskId: 'T1',
        ownerPid: null,
        serverPid: null,
        serverStartedAtMs: null,
        supervisorStartedAtMs: 1,
        stoppedAt: null,
        stopReason: null,
        peakFootprintBytes: 0,
      },
    });
    await holdBackgroundJob(env.tempDir, id, 'Wait for the owner');

    expect(await reapOrphanedServers(env.tempDir)).toEqual([id]);

    const notes = (await env.accessor.loadSingleTask('T1'))?.notes ?? [];
    expect(notes.at(-1)).toContain(`Supervised server ${id} stopped (supervisor-lost)`);
    expect(notes.at(-1)).toContain(`Log: ${logPath}`);
    expect(notes.some((note) => note.includes(old))).toBe(true);
    const now = await readLeadCrashCheckpoint(env.tempDir);
    const derived = await readDerivedLeadWork(env.tempDir, now);
    expect(derived?.tasks.find((task) => task.id === 'T1')?.latestNote).toContain(id);
    const reads = [
      now,
      derived,
      await readLeadCheckpointRecovery(env.tempDir),
      await readResumeLead(env.tempDir, false, true),
      await computeResumeSummary(env.tempDir, true),
      await computeBriefing(env.tempDir),
    ];
    for (const read of reads) expect(JSON.stringify(read)).not.toContain('held-server');
  });

  it('T16039 long hold reasons keep the checkpoint read within its budget', async () => {
    for (let i = 0; i < 30; i++)
      await registerBackgroundJob(env.tempDir, {
        command: 'w',
        purpose: 'p',
        restartHint: 'w',
        sessionId: LEAD,
      });
    await saveAction();
    for (const { id } of await listBackgroundJobs(env.tempDir))
      await holdBackgroundJob(env.tempDir, id, 'r'.repeat(300));
    const read = await readLeadCrashCheckpoint(env.tempDir);
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(8192);
    expect((read?.jobs.length ?? 0) + (read?.omitted.jobs ?? 0)).toBe(31);
    expect(read?.omitted.jobs).toBeGreaterThan(0);
  });

  it('T15942 both snapshots give the hold counts of now, the current one beside the newer work', async () => {
    await saveAction();
    const taken = await readLeadCrashCheckpoint(env.tempDir);
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_PREVIOUS_KEY, taken);
    // Written behind the back of the lead, so neither snapshot knows them. T3 is no root.
    for (const id of ['T1', 'T3'])
      await env.accessor.updateTaskFields(id, {
        notesJson: JSON.stringify(['2026-12-27 08:00:00 UTC: STOP: wait for the owner']),
        claimedBySession: WORKER,
        claimedByAgent: 'another-worker',
        claimedAt: new Date().toISOString(),
        leaseExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    const counts = { holdsTotal: 1, outsideHolds: expect.stringMatching(/^1 /) };
    const previous = await readLeadCheckpointRecovery(env.tempDir, true);
    expect(previous).toMatchObject({ ...counts, at: taken?.at });
    expect(previous).not.toHaveProperty('listsReadAt');
    expect(await readLeadCheckpointRecovery(env.tempDir)).toMatchObject({
      ...counts,
      at: taken?.at,
      listsReadAt: expect.any(String),
      tasks: expect.arrayContaining([expect.objectContaining({ id: 'T1', sessionId: WORKER })]),
    });
  });

  it('T15942 an automatic seed cannot mask a .19 typed continuation and its STOP', async () => {
    const stop = 'STOP delivery pending review';
    await updateTask(
      { taskId: 'T1', notes: 'Review PR #430', checkpointPr: 430, checkpointBlockers: [stop] },
      env.tempDir,
      env.accessor,
    );
    // A .19 project has a stamped continuation note and no machine snapshot.
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_KEY, null);
    const original = await readLeadCheckpointRecovery(env.tempDir);
    expect(original).toMatchObject({
      source: 'continuation-note',
      intent: { savedNextAction: 'Review PR #430', blockers: [stop] },
    });
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    const warning = drainWarnings()?.find((entry) => entry.code === 'W_LEAD_ACTION');
    expect(await readLeadCheckpointRecovery(env.tempDir)).toMatchObject({
      source: 'continuation-note',
      intent: { savedNextAction: 'Review PR #430', blockers: [stop] },
      holds: [{ text: stop }],
      transferAuthorized: false,
    });
    expect(warning).toBeUndefined();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ intent: null });
  });

  it('T15942 warns a lead bound to a worker without seating the worker', async () => {
    await bindTestSession(env, WORKER);
    await setSessionSpawnedBy(WORKER, LEAD, env.tempDir);
    actAs(WORKER, LEAD_HARNESS, 'lead');
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, WORKER);
    const warning = drainWarnings()?.find((entry) => entry.code === 'W_LEAD_NOT_RECORDED');
    expect(warning?.message).toContain(WORKER);
    expect(warning?.message).toContain('cleo session board --lead');
    expect(warning?.message).not.toContain('session start --agent');
    expect(warning?.message).not.toContain('cleo session end');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
    expect(await readLeadCheckpointRecovery(env.tempDir)).toMatchObject({
      source: 'derived',
      intent: null,
      transferAuthorized: false,
    });
  });

  it('T15942 warns an unverified caller without trusting a lead role or creating a seat', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    const warning = drainWarnings()?.find((entry) => entry.code === 'W_LEAD_NOT_RECORDED');
    expect(warning?.message).toContain('cleo session board --lead');
    expect(warning?.message).not.toContain('session start --agent');
    expect(warning?.message).not.toContain('cleo session end');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
    expect(await readLeadCheckpointRecovery(env.tempDir)).toMatchObject({
      source: 'derived',
      transferAuthorized: false,
      tasks: [{ id: 'T3', sessionId: 'ses_worker' }],
    });
  });

  it.each([
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'KIMI_CODE_SESSION_ID',
  ])('T15942 a verified %s lead needs neither a role flag nor a hook', async (provider) => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv(provider, LEAD_HARNESS);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(drainWarnings()).toContainEqual(expect.objectContaining({ code: 'W_LEAD_ACTION' }));
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: null,
      tasks: [{ id: 'T3' }],
    });
  });

  it('T15942 reminds a verified seat in a shell with no provider or Stop hook', async () => {
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(drainWarnings()).toContainEqual(expect.objectContaining({ code: 'W_LEAD_ACTION' }));
  });

  /** Whether an ordinary command two minutes after the last save advanced the checkpoint. */
  const refreshes = async (sessionId = LEAD) => {
    const before = await readLeadCrashCheckpoint(env.tempDir);
    if (!before) throw new Error('no checkpoint to refresh');
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, sessionId, Date.parse(before.at) + 120_000);
    return (await readLeadCrashCheckpoint(env.tempDir))?.at !== before.at;
  };
  /** The warnings of a command whose output was written, as the CLI confirms them. */
  const printed = async () => {
    const warnings = drainWarnings();
    takeWarningReceipt()?.();
    await awaitBackgroundOps();
    return warnings;
  };
  const notLead = async () =>
    (await printed())?.find((entry) => entry.code === 'W_LEAD_NOT_RECORDED');

  it.each([
    'lead',
    undefined,
  ])('T15942 a lead whose AgentMBX answers in 200 ms keeps saving and is not told it is no lead (role %s)', async (role) => {
    vi.stubEnv('CLEO_AGENT_ROLE', role);
    seat(LEAD_HARNESS, 0.2);
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(await notLead()).toBeUndefined();
    expect(await refreshes()).toBe(true);
    expect(await notLead()).toBeUndefined();
  });

  it('T15942 a timed-out check is unknown: only the verified owner keeps saving, and nobody is warned', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    seat(LEAD_HARNESS, 5);
    expect(await refreshes()).toBe(true);
    expect(await notLead()).toBeUndefined();
    // Another conversation of the same session, and an owner no check ever verified.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'another-harness');
    expect(await refreshes()).toBe(false);
    expect(await notLead()).toBeUndefined();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', LEAD_HARNESS);
    const { seat: _, ...old } =
      (await env.accessor.getMetaValue<Record<string, unknown>>(LEAD_CHECKPOINT_KEY)) ?? {};
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_KEY, old);
    expect(await refreshes()).toBe(false);
  }, 30_000);

  it('T15942 a stuck AgentMBX gets one full wait a minute, however often the lead saves', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    const start = Date.parse((await readLeadCrashCheckpoint(env.tempDir))?.at ?? '');
    seat(LEAD_HARNESS, 5);
    const took = async (afterMs: number) => {
      const from = performance.now();
      await heartbeatProjectSession(env.tempDir, LEAD, start + afterMs);
      return performance.now() - from;
    };
    expect(await took(30_000)).toBeLessThan(1000);
    expect(await took(70_000)).toBeGreaterThan(1400);
    expect(await took(80_000)).toBeLessThan(1000);
    // Saves between the full checks must not postpone the next one.
    for (const [afterMs, claimedBySession] of [
      [90_000, LEAD],
      [110_000, null],
    ] as const) {
      await env.accessor.updateTaskFields('T2', {
        claimedBySession,
        claimedByAgent: claimedBySession,
        claimedAt: claimedBySession && new Date().toISOString(),
        leaseExpiresAt: claimedBySession && new Date(Date.now() + 3_600_000).toISOString(),
      });
      expect(await took(afterMs)).toBeLessThan(1000);
      const saved = await readLeadCrashCheckpoint(env.tempDir);
      expect(Date.parse(saved?.at ?? '')).toBe(start + afterMs);
    }
    expect(await took(135_000)).toBeGreaterThan(1400);
  });

  it('T15942 an owner AgentMBX has since replaced cannot save during a later timeout', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    seat('new-lead-harness');
    expect(await refreshes()).toBe(false);
    seat(LEAD_HARNESS, 5);
    expect(await refreshes()).toBe(false);
  }, 30_000);

  it('T15942 a lead in a shell without a provider id still saves, until another lead is live', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    expect(await refreshes()).toBe(true);
    seat('new-lead-harness');
    expect(await refreshes()).toBe(false);
  });

  it('T15942 tells a caller that AgentMBX names a live lead in another conversation', async () => {
    seat('new-lead-harness');
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect((await notLead())?.message).toContain('the-lead');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
    // An agent working under its own name never claimed to lead.
    const session = await getSession(LEAD, env.tempDir);
    if (!session) throw new Error('missing session');
    await env.accessor.upsertSingleSession({ ...session, agentHandle: 'reviewer' });
    await heartbeatProjectSession(env.tempDir, LEAD, Date.now() + 120_000);
    expect(await notLead()).toBeUndefined();
  });

  const nextTo = async (sessionId: string, conversation: string, name: string, parent?: string) => {
    const lead = await getSession(LEAD, env.tempDir);
    if (!lead) throw new Error('missing session');
    await env.accessor.upsertSingleSession({
      ...lead,
      id: sessionId,
      agentHandle: name,
      agentIdentifier: name,
      parentSessionId: parent,
    });
    actAs(sessionId, conversation);
  };

  it('T15942 a refusal that comes after the response is shown by the next command, once', async () => {
    seat('new-lead-harness', 0.3);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const at = Date.now();
    drainWarnings();
    const command = async (afterMs: number) => {
      const response = new AbortController();
      const beat = heartbeatLeadCheckpoint(env.tempDir, LEAD, at + afterMs, response.signal);
      setTimeout(() => response.abort(), 250);
      await beat;
      return (await notLead())?.message;
    };
    expect(await command(0)).toBeUndefined();
    expect(await command(1000)).toContain('The live lead is the-lead');
    expect(await command(2000)).toBeUndefined();
  });

  it('T15942 a refusal found at a turn end is shown by the next command', async () => {
    seat('new-lead-harness', 0.6);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const at = Date.now();
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { external: true, nowMs: at });
    await heartbeatProjectSession(env.tempDir, LEAD, at + 1000);
    expect((await notLead())?.message).toContain('the-lead');
  });

  it('T15942 two sessions that are both not the lead are each told once', async () => {
    seat('new-lead-harness');
    const at = Date.now();
    const told = [];
    for (let i = 0; i < 3; i++)
      for (const [sessionId, conversation] of [
        [LEAD, 'one'],
        [NEXT_LEAD, 'two'],
      ] as const) {
        await nextTo(sessionId, conversation, 'the-lead');
        drainWarnings();
        await heartbeatProjectSession(env.tempDir, sessionId, at + i * 1000);
        told.push(!!(await notLead()));
      }
    expect(told).toEqual([true, true, false, false, false, false]);
  });

  it('T15942 a named subagent in the conversation of the lead is not told it is no lead', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    const lead = await getSession(LEAD, env.tempDir);
    if (!lead) throw new Error('missing session');
    await env.accessor.upsertSingleSession({ ...lead, agentHandle: 'the-lead' });
    await nextTo(NEXT_LEAD, LEAD_HARNESS, 'sub', LEAD);
    vi.stubEnv('CLEO_AGENT_ID', 'sub');
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, NEXT_LEAD);
    expect(await notLead()).toBeUndefined();
    // The lead itself, bound to that child, still is.
    vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
    await heartbeatProjectSession(env.tempDir, NEXT_LEAD);
    expect((await notLead())?.message).toContain(NEXT_LEAD);
  });

  it('T15942 names the command that moves the seat to this conversation, not its provider id', async () => {
    seat('new-lead-harness');
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD);
    const message = (await notLead())?.message;
    expect(message).toContain(
      'agentmbx identity claim the-lead --cli claude --session "$CLAUDE_CODE_SESSION_ID"',
    );
    expect(message).not.toContain(LEAD_HARNESS);
  });

  it('T15942 with a stuck AgentMBX only one of several simultaneous commands waits longer', async () => {
    seat('new-lead-harness', 5);
    await nextTo(NEXT_LEAD, 'agent', 'worker');
    const at = Date.now();
    const took = () =>
      Promise.all(
        Array.from({ length: 4 }, async () => {
          const from = performance.now();
          await heartbeatLeadCheckpoint(env.tempDir, NEXT_LEAD, at);
          return performance.now() - from;
        }),
      );
    expect((await took()).filter((ms) => ms >= 450)).toHaveLength(1);
    expect((await took()).filter((ms) => ms >= 450)).toHaveLength(0);
  });

  it('T15942 a declared lead AgentMBX cannot confirm is told, and waits in full once a minute', async () => {
    seat(LEAD_HARNESS, 5);
    const at = Date.now();
    const run = async (afterMs: number) => {
      drainWarnings();
      const from = performance.now();
      await heartbeatProjectSession(env.tempDir, LEAD, at + afterMs);
      return [performance.now() - from > 1400, (await printed()) ?? []];
    };
    expect(await run(0)).toEqual([
      true,
      [
        expect.objectContaining({
          code: 'W_LEAD_SEAT_UNVERIFIED',
          message: expect.stringContaining('cleo session board --lead --crash-checkpoint'),
        }),
      ],
    ]);
    expect(await run(1000)).toEqual([false, []]);
  }, 30_000);

  it('T15942 shows the claims a dead lead lost beside the current ones', async () => {
    const claim = (id: string, sessionId: string | null) =>
      env.accessor.updateTaskFields(id, {
        claimedBySession: sessionId,
        claimedByAgent: sessionId,
        claimedAt: sessionId && new Date().toISOString(),
        leaseExpiresAt: sessionId && new Date(Date.now() + 3_600_000).toISOString(),
      });
    await claim('T1', LEAD);
    await claim('T2', LEAD);
    await heartbeatProjectSession(env.tempDir, LEAD);
    const saved = await readLeadCrashCheckpoint(env.tempDir);
    const session = await getSession(LEAD, env.tempDir);
    if (!session || !saved) throw new Error('missing lead');
    await env.accessor.upsertSingleSession({ ...session, status: 'ended' });
    await claim('T1', null);
    await claim('T2', NEXT_LEAD);
    const heldBy = `held by the dead lead at ${saved.at}`;
    const freed = expect.objectContaining({ id: 'T1', sessionId: LEAD, heldBy });
    const view = await readLeadCheckpointRecovery(env.tempDir);
    expect(view).toMatchObject({
      tasks: expect.arrayContaining([
        freed,
        expect.objectContaining({ id: 'T2', sessionId: NEXT_LEAD, heldBy }),
        expect.not.objectContaining({ heldBy }),
      ]),
    });
    expect((await readLeadCheckpointItems(env.tempDir, 'tasks')).items).toContainEqual(freed);
    // Finished work was not lost.
    await env.accessor.updateTaskFields('T1', { status: 'done', pipelineStage: 'contribution' });
    expect(JSON.stringify(await readLeadCheckpointRecovery(env.tempDir))).not.toContain('"T1"');
  });

  it('T15942 bounds missing and stale action reminders independently of automatic refreshes', async () => {
    const start = Date.now();
    const reminder = async (now: number) => {
      drainWarnings();
      await heartbeatProjectSession(env.tempDir, LEAD, now);
      return drainWarnings()?.find((entry) => entry.code === 'W_LEAD_ACTION')?.message;
    };
    const command = 'cleo update T1 --checkpoint-pr 430 --note';
    expect(await reminder(start)).toContain(command);
    expect(await reminder(start + 1000)).toBeUndefined();
    await saveAction();
    expect(await reminder(start + 60_000)).toBeUndefined();
    // Refreshing the local facts must not make the saved action young again.
    await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { nowMs: start + 29 * 60_000 });
    const stale = await reminder(start + 32 * 60_000);
    expect(stale).toMatch(/stale/i);
    expect(stale).toContain(command);
    expect(await reminder(start + 32 * 60_000 + 1000)).toBeUndefined();
  });

  it('T15942 forwards only one reminder to the same conversation and bound session', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    const read = (id: string, native: string) =>
      takeLeadActionReminder(env.tempDir, { ...process.env, CLEO_SESSION_ID: id }, native);
    expect(read(WORKER, LEAD_HARNESS)).toBeUndefined();
    expect(read(LEAD, 'different')).toBeUndefined();
    expect(read(LEAD, LEAD_HARNESS)).toContain('cleo update T1 --checkpoint-pr 430');
    expect(read(LEAD, LEAD_HARNESS)).toBeUndefined();
  });

  it('T15942 suppresses an outstanding turn reminder when the lead saves the action', async () => {
    await heartbeatProjectSession(env.tempDir, LEAD);
    await saveAction();
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(takeLeadActionReminder(env.tempDir, process.env, LEAD_HARNESS)).toBeUndefined();
  });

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

  it('saves a worker checkpoint note without replacing the lead, and keeps its mail', async () => {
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
    await expectUnverified('Worker replacement', 'AgentMBX does not name it', 'Merge PR #430');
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

  it('T16442 the timeout notice recovers a newer explicit save beside the verified action', async () => {
    await saveAction();
    // A fresh conversation cannot reuse the prior conversation's verified seat.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'replacement-harness');
    seat(LEAD_HARNESS, 5);
    drainWarnings();
    await heartbeatProjectSession(env.tempDir, LEAD, Date.now() + 120_000);
    const notice = (await printed())?.find((warning) => warning.code === 'W_LEAD_SEAT_UNVERIFIED');
    const next = 'Wait for the release review before merging';
    const { task } = await saveAction(next);
    expect(task.notes?.at(-1)).toContain('"unverified":true');
    expect(await readLeadCheckpointRecovery(env.tempDir)).toMatchObject({
      intent: { savedNextAction: 'Merge PR #430' },
      unverifiedSave: {
        text: next,
        author: expect.stringContaining(LEAD),
        read: expect.stringContaining(
          `cleo show T1 --recent-notes 1 --before-note ${task.notes?.length} `,
        ),
      },
    });
    expect(notice?.message).toContain('cleo session board --lead --crash-checkpoint.');
    expect(notice?.message).toContain('unverifiedSave');
    expect(notice?.message).not.toContain('--field');
  }, 30_000);

  /**
   * Save as a caller who may not hold the seat: the note is kept and marked, with a warning.
   * `inForce` is what every reader follows: this save, unless it stays beside the lead's (T16164).
   */
  const expectUnverified = async (notes: string, why: string, inForce = notes) => {
    drainWarnings();
    const { task } = await saveAction(notes);
    const saved = task.notes?.at(-1) ?? '';
    expect(JSON.parse(saved.slice(saved.indexOf('{')))).toMatchObject({
      leadHandoff: { savedNextAction: notes },
      unverified: true,
    });
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        code: 'W_LEAD_SEAT_UNVERIFIED',
        message: expect.stringContaining(why),
      }),
    );
    const board = await readResumeLead(env.tempDir, false);
    expect(board.handoff).toMatchObject({ success: true, data: { savedNextAction: inForce } });
    expect('unverifiedSave' in board).toBe(inForce !== notes);
  };
  const bindProcess = (sessionId: string, key: string) =>
    bindTerminalToSession(sessionId, env.tempDir, [{ key, source: 'process', kind: 'harness' }]);

  /** Seed WORKER as a session that is not the project lead, and act from it. */
  const actAsOther = async (kind: string) => {
    await bindTestSession(env, WORKER);
    if (kind === 'Agent-tool worker') {
      // Its own session, inside the lead's harness session, carrying only a parent.
      const session = await getSession(WORKER, env.tempDir);
      if (!session) throw new Error('worker session was not seeded');
      await env.accessor.upsertSingleSession({ ...session, parentSessionId: LEAD });
      expect((await getSession(WORKER, env.tempDir))?.spawnedBySessionId ?? null).toBeNull();
      return actAs(WORKER, LEAD_HARNESS);
    }
    if (kind === 'spawned epic lead')
      expect(await setSessionSpawnedBy(WORKER, LEAD, env.tempDir)).toBe(true);
    if (kind.endsWith('epic lead')) {
      mkdirSync(leadRecordsDir(env.tempDir), { recursive: true });
      writeLeadRecord(env.tempDir, {
        epicId: 'T9',
        processes: [],
        mode: 'interactive',
        cleoSessionId: WORKER,
        providerSessionId: 'harness-epic',
        providerCli: 'claude',
        mailbox: null,
        tempDir: null,
        startedAt: new Date().toISOString(),
      });
      return actAs(WORKER, 'harness-epic', 'lead');
    }
    return actAs(WORKER, LEAD_HARNESS, 'worker');
  };
  const OTHERS = ['declared worker', 'Agent-tool worker', 'epic lead', 'spawned epic lead'];

  it.each(OTHERS)('a %s cannot take an empty seat, and the incumbent still can', async (kind) => {
    await actAsOther(kind);
    // An ordinary mutation must not seat it either.
    await heartbeatProjectSession(env.tempDir, WORKER);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, WORKER, { force: true })).toBe('not-lead');
    await expectUnverified('Other action', `Session ${WORKER} did not take`);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();

    // The incumbent needs no declared role.
    actAs(LEAD, LEAD_HARNESS);
    await saveAction();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
    });
  });

  it.each(OTHERS)('a %s cannot inherit a freed seat, and the next incumbent can', async (kind) => {
    await saveAction();
    await updateSession(LEAD, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    await actAsOther(kind);
    await heartbeatProjectSession(env.tempDir, WORKER);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, WORKER, { force: true })).toBe('not-lead');
    await expectUnverified('Other action', `Session ${WORKER} did not take`, 'Merge PR #430');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ sessionId: LEAD });

    await bindTestSession(env, NEXT_LEAD);
    seat('harness-next');
    actAs(NEXT_LEAD, 'harness-next');
    await saveAction('Next action');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: NEXT_LEAD,
      intent: { savedNextAction: 'Next action' },
      transfer: { from: LEAD, to: NEXT_LEAD, reason: 'session-ended' },
    });
  });

  it.each([
    ['AgentMBX is disabled', 'disabled'],
    ['AgentMBX times out', 'timeout'],
    ['no lead is claimed', 'no-local-record'],
    ['the caller has no provider id', 'does not name it'],
    ['CLEO_AGENT_ID names another agent', 'does not name it'],
  ])('saves the note unverified, and nobody takes the seat, when %s', async (cause, why) => {
    const binary = join(env.tempDir, 'agentmbx');
    if (cause === 'AgentMBX is disabled') vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    if (cause === 'AgentMBX times out') writeFileSync(binary, '#!/bin/sh\nexec sleep 5\n');
    if (cause === 'no lead is claimed') {
      const { id } = JSON.parse(readFileSync(join(env.cleoDir, 'project.json'), 'utf8'));
      const free = { key: id, epoch: 0, state: 'none', evidence: null, head: null };
      writeFileSync(binary, `#!/bin/sh\necho '${JSON.stringify({ ...free, liveness: null })}'\n`);
    }
    if (cause === 'the caller has no provider id') vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    if (cause === 'CLEO_AGENT_ID names another agent') vi.stubEnv('CLEO_AGENT_ID', 'other');
    await expectUnverified('Merge PR #430', why);
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
  });

  it('a session started inside the lead harness is its child, never the lead', async () => {
    const start = await inLeadHarness();
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const expectChild = async (id: string, parent: string) => {
      const session = await getSession(id, env.tempDir);
      expect(session?.parentSessionId).toBe(parent);
      if (!session) throw new Error('unreachable');
      expect(await isLeadSession(env.tempDir, session)).toBe(false);
      await heartbeatProjectSession(env.tempDir, id);
      expect(await refreshLeadCrashCheckpoint(env.tempDir, id, { force: true })).toBe('not-lead');
      await expectUnverified('Worker action', `it is a child of session ${parent}`);
      expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
      expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({
        allowed: false,
        reason: 'worker',
        sessionId: id,
      });
    };

    const lead = await start();
    expect((await getSession(lead, env.tempDir))?.parentSessionId ?? null).toBeNull();
    // Even one that takes the lead's own name.
    const first = await start('the-lead');
    await expectChild(first, lead);
    // The next child still finds the lead after the first one ended.
    await end(first);
    await expectChild(await start('worker-b'), lead);

    vi.stubEnv('CLEO_SESSION_ID', lead);
    expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({
      allowed: true,
      authority: { delegation: { kind: 'project-lead' } },
    });
    await saveAction();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ sessionId: lead });

    // Ended leads own nothing: the lead's next session is a root again.
    await updateSession(lead, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    await unbindSessionTerminals(lead, env.tempDir);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    const next = await getSession(await start('the-lead-2'), env.tempDir);
    expect(next?.parentSessionId ?? null).toBeNull();
    // Named as someone else, it is not the lead even with no lead session to be a child of.
    expect(next && (await isLeadSession(env.tempDir, next))).toBe(false);
  });

  /**
   * Start real sessions in the lead's harness, with no parent set by hand, and act as each one.
   * The conversation stays with its live holder (T15876), so a later session is named explicitly.
   */
  const inLeadHarness = async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    await updateSession(LEAD, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    return async (agentHandle?: string) => {
      vi.stubEnv('CLEO_SESSION_ID', undefined);
      const started = await sessionStart(env.tempDir, { agentHandle });
      if (!started.success || !started.data) throw new Error(JSON.stringify(started));
      const { id, boundTo } = started.data;
      if (boundTo?.includes('agent')) vi.stubEnv('CLEO_SESSION_ID', id);
      return id;
    };
  };
  const end = async (id: string) => {
    if (process.env['CLEO_SESSION_ID'] === id) vi.stubEnv('CLEO_SESSION_ID', undefined);
    await updateSession(id, { status: 'ended', endedAt: new Date().toISOString() }, env.tempDir);
    await unbindSessionTerminals(id, env.tempDir);
  };
  const sessionOf = async (id: string) => {
    const session = await getSession(id, env.tempDir);
    if (!session) throw new Error(`no session ${id}`);
    return session;
  };
  /** Neither the seat nor a goal, with and without the lead role the child inherits. */
  const expectNoStanding = async (id: string, why: string, fix: string) => {
    expect(await isLeadSession(env.tempDir, await sessionOf(id))).toBe(false);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, id, { force: true })).toBe('not-lead');
    await expectUnverified('Uncertain action', why);
    await saveAction('Uncertain action');
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining(fix) }),
    );
    expect(await readLeadCrashCheckpoint(env.tempDir)).toBeNull();
    for (const role of ['lead', undefined]) {
      vi.stubEnv('CLEO_AGENT_ROLE', role);
      expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({
        allowed: false,
        sessionId: id,
      });
    }
  };

  /** Run every quoted command of a refusal, in order, except the `resume` alternative. */
  const follow = async (message: string, start: (agent?: string) => Promise<string>) => {
    let started: string | undefined;
    for (const [, command = ''] of message.matchAll(/'(cleo session [^']+)'/g)) {
      const [, id] = command.match(/^cleo session end --session (\S+)$/) ?? [];
      const [, agent] = command.match(/^cleo session start --agent (.+)$/) ?? [];
      if (id) await end(id);
      else if (command === 'cleo session end')
        await end((await resolveBoundSessionId(env.tempDir)) ?? 'none');
      else if (agent) started = await start(agent);
      else expect(command).toMatch(/^cleo session (resume \S+|board --lead)$/);
    }
    // Without a known name the text says how to find it: the board shows AgentMBX's lead.
    if (/start a session under the lead's agent name/.test(message))
      started = await start('the-lead');
    return started;
  };
  /** The recovery the refused save printed. */
  const refusalOf = async (action: string) => {
    drainWarnings();
    await saveAction(action);
    const refusal = drainWarnings()?.find((w) => w.code === 'W_LEAD_SEAT_UNVERIFIED');
    if (!refusal) throw new Error('the save was not refused');
    return refusal.message;
  };
  const expectLeads = async (id: string | undefined) => {
    expect(id).toBeTruthy();
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    await saveAction('Continue');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ sessionId: id });
    expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({
      allowed: true,
      authority: { actor: { sessionId: id }, delegation: { kind: 'project-lead' } },
    });
  };

  it('an implicit session never takes the seat or starts a goal, also after the lead ends', async () => {
    const start = await inLeadHarness();
    const lead = await start('the-lead');
    // As after an older release's helper took the shared key and ended: only the proof row is left.
    getNativeTasksDb(env.tempDir)
      ?.prepare(
        "UPDATE session_terminal_bindings SET binding_key = binding_key || '|session:' || session_id WHERE session_id = ? AND key_kind = 'provider' AND instr(binding_key, '|session:') = 0",
      )
      .run(lead);
    const implicit = (await startImplicitSession(env.tempDir))?.sessionId ?? '';
    expect(await resolveBoundSessionId(env.tempDir)).toBe(implicit);
    expect((await sessionOf(implicit)).parentSessionId).toBe(lead);
    const why = 'CLEO started it by itself';
    await expectNoStanding(implicit, why, `'cleo session end --session ${lead}'`);
    await end(lead);
    await expectNoStanding(implicit, why, "'cleo session end', then start a session under");
    expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({ reason: 'implicit' });
    await expectLeads(await follow(await refusalOf('Uncertain action'), start));
  });

  it('an implicit session with no other session in its harness has no standing either', async () => {
    const start = await inLeadHarness();
    const implicit = (await startImplicitSession(env.tempDir))?.sessionId ?? '';
    expect((await sessionOf(implicit)).parentSessionId ?? null).toBeNull();
    await expectNoStanding(implicit, 'CLEO started it by itself', "'cleo session end', then");
    // A new session beside it is its child, and that refusal's commands work too.
    const beside = await start('the-lead');
    expect((await sessionOf(beside)).parentSessionId).toBe(implicit);
    const refusal = await refusalOf('Beside it');
    expect(refusal).not.toContain('cleo session resume');
    await expectLeads(await follow(refusal, start));
  });

  it('a named agent whose parent is hidden by an ended helper still records the lead', async () => {
    const start = await inLeadHarness();
    const lead = await start('the-lead');
    await end(await start('helper'));
    vi.stubEnv('CLEO_AGENT_ID', 'worker-c');
    const agent = (await startImplicitSession(env.tempDir))?.sessionId ?? '';
    expect((await sessionOf(agent)).parentSessionId).toBe(lead);
  });

  it('every refusal of a differently named second session names the commands that work', async () => {
    const start = await inLeadHarness();
    const first = await start('the-lead');
    const second = await start('second-window');
    // While the first lives.
    const early = await refusalOf('Too early');
    expect(early).toContain(`'cleo session resume ${first}'`);
    // After only the first ended: the next refusal names the lead, not just the board.
    await end(first);
    expect(await resolveBoundSessionId(env.tempDir)).toBe(second);
    const late = await refusalOf('Still not the lead');
    expect(late).toContain("'cleo session end', then 'cleo session start --agent the-lead'");
    const third = await follow(late, start);
    await expectLeads(third);

    // The lead's name is taken while its session lives; that refusal's commands work as well.
    const taken = await sessionStart(env.tempDir, { agentHandle: 'the-lead' });
    expect(taken.success).toBe(false);
    const fix = taken.success ? '' : (taken.error?.fix ?? '');
    expect(fix).toContain(`'cleo session resume ${third}'`);
    await expectLeads(await follow(fix, start));
  });

  it('following the first refusal alone lets a differently named second session lead', async () => {
    const start = await inLeadHarness();
    await start('the-lead');
    await start('second-window');
    await expectLeads(await follow(await refusalOf('Too early'), start));
  });

  it('a failed parent lookup starts the session but never grants the seat or a goal', async () => {
    const start = await inLeadHarness();
    const lead = await start();
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('fixture store is not open');
    // Only the lookup's read fails: the binding write after it still takes the shared key.
    const prepare = db.prepare.bind(db);
    const broken = vi.spyOn(db, 'prepare').mockImplementation((query, ...rest) => {
      if (query.includes('instr(')) throw new Error('injected lookup failure');
      return prepare(query, ...rest);
    });
    drainWarnings();
    const child = await start('the-lead');
    expect(broken.mock.calls.some(([query]) => query.includes('instr('))).toBe(true);
    broken.mockRestore();
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        code: 'W_LEAD_SEAT_UNVERIFIED',
        message: expect.stringContaining("'cleo session end', then start a session under"),
      }),
    );
    const recovery = "run 'cleo session end', then start a session under";
    await expectNoStanding(child, 'could not read which session owns its harness', recovery);
    // The lead it hid stays findable, and its end does not settle the unknown parent.
    await end(child);
    const second = await start('the-lead');
    expect((await sessionOf(second)).parentSessionId).toBe(lead);
    await end(lead);
    expect(await isLeadSession(env.tempDir, await sessionOf(child))).toBe(false);
  });

  it('a lookup that fails during the check refuses the seat and a goal', async () => {
    const start = await inLeadHarness();
    const lead = await start();
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('fixture store is not open');
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((query, ...rest) => {
      if (query.includes('instr(')) throw new Error('injected lookup failure');
      return prepare(query, ...rest);
    });
    await expectNoStanding(lead, 'could not read which session owns its harness', 'cleo doctor');
  });

  it("a lead's second session takes the seat and may start a goal once the first ends", async () => {
    const start = await inLeadHarness();
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    const first = await start();
    await saveAction();
    const second = await start('the-lead');
    await expectUnverified('Too early', `it is a child of session ${first}`, 'Merge PR #430');
    await saveAction('Too early');
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining(`cleo session end --session ${first}`),
      }),
    );
    // A third child under the lead's name waits for the second; another agent's never counts.
    const worker = await start('worker-b');
    const third = await start('the-lead-2');
    await end(first);
    vi.stubEnv('CLEO_SESSION_ID', second);
    await saveAction('Continue');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: second,
      transfer: { from: first, to: second, reason: 'session-ended' },
    });
    expect(await resolveGoalStartAuthority(env.tempDir)).toMatchObject({
      allowed: true,
      authority: { actor: { sessionId: second }, delegation: { kind: 'project-lead' } },
    });
    expect(await isLeadSession(env.tempDir, await sessionOf(worker))).toBe(false);
    const named = (name: string | null) => ({ agentHandle: name, agentIdentifier: name });
    const later = await sessionOf(third);
    // Without the lead's name it may be any worker; with it, the older second session wins.
    expect(await isLeadSession(env.tempDir, { ...later, ...named(null) })).toBe(false);
    expect(await isLeadSession(env.tempDir, { ...later, ...named('the-lead') })).toBe(false);
    await end(second);
    expect(await isLeadSession(env.tempDir, { ...later, ...named(null) })).toBe(false);
    expect(await isLeadSession(env.tempDir, { ...later, ...named('the-lead') })).toBe(true);
  });

  it('beside a human session the harness adopted, the seat waits until that session ends', async () => {
    const start = await inLeadHarness();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
    vi.stubEnv('TERM_SESSION_ID', 'tab-1');
    const human = await start();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', LEAD_HARNESS);
    // The harness works in the human's session first, which binds its id there.
    expect(await resolveBoundSessionId(env.tempDir)).toBe(human);
    drainWarnings();
    const own = await start('the-lead');
    expect(drainWarnings()).toContainEqual(
      expect.objectContaining({
        code: 'W_LEAD_SEAT_UNVERIFIED',
        message: expect.stringContaining(`cleo session end --session ${human}`),
      }),
    );
    expect((await sessionOf(own)).parentSessionId ?? null).toBeNull();
    const recovery = `cleo session end --session ${human}`;
    await expectNoStanding(own, `shares the harness session of session ${human}`, recovery);
    await end(human);
    await saveAction();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({ sessionId: own });
  });

  it('keeps a long unverified action on the board, sharing one copy with the handoff', async () => {
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    await expectUnverified('Check PR #430. '.padEnd(4158, 'x'), 'disabled');
    const [root] = (await readResumeLead(env.tempDir, false, false, true)).roots;
    expect(root).toMatchObject({
      noteParts: { suffix: expect.stringMatching(/,"unverified":true\}$/) },
    });
  });

  it('does not repeat a held action in the checkpoint preview', async () => {
    await saveAction('Merge PR #430');
    expect((await readResumeLead(env.tempDir, false)).checkpointAge?.recovery).toHaveProperty(
      'intent',
    );
    await updateTask({ taskId: 'T2', notes: 'HOLD: do not merge yet.' }, env.tempDir, env.accessor);
    const board = await readResumeLead(env.tempDir, false);
    expect(board.handoffState).toBe('held');
    expect(board.checkpointAge?.recovery).toEqual({
      read: 'cleo session board --lead --crash-checkpoint',
    });
  });

  it('repeats no action in the checkpoint preview of a partial board', async () => {
    await saveAction('Merge PR #430');
    // One STOP too large for any board: it is counted, not shown.
    await addLeadDirective(env.tempDir, { text: `STOP merging. ${'x'.repeat(9000)}` });
    const board = await readResumeLead(env.tempDir, false);
    expect(board.handoffState).toBe('partial');
    // The preview would fit, so it is hidden by rule and not for lack of room.
    expect(Buffer.byteLength(JSON.stringify(board))).toBeLessThan(8192 - 2048);
    expect(board.checkpointAge?.recovery).toEqual({
      read: 'cleo session board --lead --crash-checkpoint',
    });
  });

  it('a session stored without a parent is still a child of an older one in its harness', async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    await bindTerminalToSession(LEAD, env.tempDir);
    await bindTestSession(env, WORKER);
    const later = new Date(Date.now() + 1000).toISOString();
    const [lead, worker] = [
      await getSession(LEAD, env.tempDir),
      await getSession(WORKER, env.tempDir),
    ];
    if (!lead || !worker) throw new Error('sessions were not seeded');
    expect(await isLeadSession(env.tempDir, { ...worker, startedAt: later })).toBe(false);
    expect(await isLeadSession(env.tempDir, lead)).toBe(true);
  });

  it('T15777: a fresh provider holding the live project seat recovers an unnamed checkpointed lead', async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    await saveAction();
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      agent: null,
    });
    await bindProcess(LEAD, 'harness:claude:999999999@gone');
    actAs('', 'restarted');
    seat('restarted');
    expect(await sessionStatus(env.tempDir)).toMatchObject({
      success: true,
      data: { bindingSource: 'seat', session: { id: LEAD } },
    });
    expect(await resolveBoundSessionId(env.tempDir)).toBe(LEAD);
  });

  it('keeps the seat from the next lead while the holder may live, and saves its note', async () => {
    await saveAction();
    await bindTestSession(env, NEXT_LEAD);
    // No recorded process: unknown liveness is never proof of death.
    await expectUnverified('Successor action', `session ${LEAD} still holds the seat`);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, NEXT_LEAD)).toBe('seat-held');
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      sessionId: LEAD,
      intent: { savedNextAction: 'Merge PR #430' },
    });
  });

  it('keeps a save beside the handoff when another session takes the seat first (T16164)', async () => {
    await saveAction();
    const stored = await env.accessor.getMetaValue<{ sessionId: string }>('lead_checkpoint');
    const run = env.accessor.transaction.bind(env.accessor);
    vi.spyOn(env.accessor, 'transaction').mockImplementationOnce(async (work) => {
      await env.accessor.setMetaValue('lead_checkpoint', { ...stored, sessionId: NEXT_LEAD });
      return run(work);
    });
    drainWarnings();
    const { task, handoff, retiredHolds } = await saveAction('Late action');
    expect(drainWarnings()).toContainEqual(expect.objectContaining({ code: 'W_LEAD_SEAT_TAKEN' }));
    expect(handoff).toBe('kept');
    expect(retiredHolds).toBeUndefined();
    expect(task.notes?.at(-1)).toMatch(/,"seat":"beside","unverified":true\}$/);
    expect(await readResumeLead(env.tempDir, false)).toMatchObject({
      handoff: { data: { savedNextAction: 'Merge PR #430' } },
      unverifiedSave: { author: expect.stringContaining(LEAD), text: 'Late action' },
    });
  });

  it.each([
    ['the stored holder is provably alive', 'beside'],
    ['the stored holder answers signal 0 with EPERM', 'beside'],
    ['it calls the lead stale', 'provisional'],
    ['nobody can be checked', 'provisional'],
    ['the caller is a worker', 'beside'],
    ['the caller was spawned', 'beside'],
    ['the caller is a child of a session that is not the holder', 'provisional'],
    ['no lead was ever known', 'none'],
  ] as const)('classes a save once when AgentMBX names no lead and %s: %s (T16164)', async (cause, seatClass) => {
    if (cause !== 'no lead was ever known') await saveAction();
    writeFileSync(join(env.tempDir, 'agentmbx'), '#!/bin/sh\nexit 3\n');
    if (cause === 'no lead was ever known') vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    if (cause === 'it calls the lead stale') seat(LEAD_HARNESS, 0, 'stale');
    if (cause.startsWith('the stored holder')) {
      const { readProcessEntry } = await import('../terminal-identity.js');
      const startedAt = readProcessEntry(process.pid)?.startedAt;
      await bindProcess(LEAD, `harness:claude:${process.pid}@${startedAt}`);
    }
    // The sandbox of an agent refuses the signal, which proves that the process exists.
    if (cause.endsWith('EPERM'))
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      });
    await bindTestSession(env, WORKER);
    actAs(WORKER, 'harness-other');
    vi.stubEnv('CLEO_AGENT_ROLE', cause === 'the caller is a worker' ? 'worker' : undefined);
    if (cause === 'the caller was spawned') await setSessionSpawnedBy(WORKER, LEAD, env.tempDir);
    if (cause.startsWith('the caller is a child')) {
      await bindTestSession(env, NEXT_LEAD);
      const session = await getSession(WORKER, env.tempDir);
      if (!session) throw new Error('worker session was not seeded');
      await env.accessor.upsertSingleSession({ ...session, parentSessionId: NEXT_LEAD });
      actAs(WORKER, 'harness-other');
    }
    const { task } = await saveAction('Other action');
    expect(task.notes?.at(-1)).toContain(`"seat":"${seatClass}","unverified":true}`);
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

  it('counts only the live AgentMBX incumbent as the project lead', async () => {
    const session = await getSession(LEAD, env.tempDir);
    if (!session) throw new Error('lead session was not seeded');
    const isLead = () => isLeadSession(env.tempDir, session);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    expect(await isLead()).toBe(true);
    seat('harness-other');
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    expect(await isLead()).toBe(false);
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    expect(await isLead()).toBe(false);
  });

  it('keeps every task, PR, worker and job beside a long action on a claimed continuation', async () => {
    const claim = (id: string) =>
      env.accessor.updateTaskFields(id, {
        claimedBySession: LEAD,
        claimedByAgent: 'lead',
        claimedAt: '2026-12-24T00:00:00.000Z',
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      });
    await claim('T1');
    const none = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
    const long = 'x'.repeat(3600);
    await saveAction(long);
    const saved = await readLeadCrashCheckpoint(env.tempDir);
    expect(saved).toMatchObject({ intent: { savedNextAction: long }, omitted: none });
    expect(saved?.tasks.map((task) => task.id).sort()).toEqual(['T1', 'T3']);
    expect([saved?.prs.length, saved?.workers.length, saved?.jobs.length]).toEqual([1, 1, 1]);

    // More board state than fits beside it: the action is trimmed, never the state.
    const ids = Array.from({ length: 8 }, (_, i) => `T${20 + i}`);
    await seedTasks(
      env.accessor,
      ids.map((id) => ({ id, title: id, status: 'pending' as const, notes: ['n'.repeat(240)] })),
    );
    for (const id of ids) await claim(id);
    await saveAction(long);
    const full = await readLeadCrashCheckpoint(env.tempDir);
    expect(full?.omitted).toEqual(none);
    expect(full?.tasks).toHaveLength(10);
    expect(full?.intent).toMatchObject({ note: null, noteOmitted: true });
    expect(full?.intent?.savedNextAction).toMatch(/^x{500,3599}…$/);
    expect(full?.expansion.note).toContain('cleo show T1');
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(8192);
    const board = await readResumeLead(env.tempDir, false);
    expect(board.handoff).toMatchObject({ success: true, data: { savedNextAction: long } });
  });

  it("keeps the lead's claims, PR links and workers beside many claims of other sessions", async () => {
    const many = (n: number, from: number) => Array.from({ length: n }, (_, i) => `T${from + i}`);
    const [own, others] = [many(5, 100), many(60, 200)];
    await seedTasks(
      env.accessor,
      [...own, ...others].map((id) => ({
        id,
        title: id,
        status: 'pending' as const,
        notes: ['n'.repeat(240)],
      })),
    );
    // The other sessions' claims are the newer ones.
    const claim = (id: string, sessionId: string, day: string) =>
      env.accessor.updateTaskFields(id, {
        claimedBySession: sessionId,
        claimedByAgent: sessionId,
        claimedAt: `2026-12-${day}T00:00:00.000Z`,
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      });
    for (const id of own) await claim(id, LEAD, '20');
    for (const id of others) await claim(id, 'ses_20261224000000_other0', '23');
    // 119 newer merged links beside the fixture's open one.
    for (let i = 0; i < 119; i++)
      await linkTaskPr(
        env.tempDir,
        { taskId: 'T2', prNumber: 1000 + i },
        { readPr: async () => ({ headSha: HEAD, state: 'MERGED', ciState: 'success' }) },
      );
    for (let i = 0; i < 17; i++)
      await recordWorker(
        {
          taskId: others[i] ?? 'T3',
          instanceId: `instance-${i}`,
          agentId: `agent-${i}`,
          provider: 'test-provider',
          pid: null,
          pgid: null,
          worktree: join('/Users/someone/Library/Application Support/cleo/worktrees/hash', `T${i}`),
          leadMailbox: 'fixture-lead',
          sessionId: LEAD,
        },
        env.tempDir,
      );
    await saveAction('Merge PR #430 on green');
    const saved = await readLeadCrashCheckpoint(env.tempDir);
    if (!saved) throw new Error('no checkpoint was saved');
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThanOrEqual(8192);
    expect(saved.intent?.savedNextAction).toBe('Merge PR #430 on green');
    // The lead's own claims come first and all fit; every section keeps a real share.
    expect(
      saved.tasks
        .slice(0, 5)
        .map((task) => task.id)
        .sort(),
    ).toEqual(own);
    expect(saved.omitted.ownTasks).toBeUndefined();
    expect(saved.prs[0]).toMatchObject({ number: 430, state: 'OPEN' });
    expect(saved.prs.length).toBeGreaterThanOrEqual(5);
    expect(saved.workers.length).toBeGreaterThanOrEqual(4);
    expect(saved.jobs).toHaveLength(1);
    // Whatever is left out is counted, with the command that lists it.
    expect(saved.omitted).toMatchObject({
      tasks: 66 - saved.tasks.length,
      prs: 120 - saved.prs.length,
      workers: 18 - saved.workers.length,
    });
    expect(saved.ageText).toContain(`${saved.omitted.tasks} more tasks not listed`);
    const work = await readDerivedLeadWork(env.tempDir, saved);
    expect(work.omitted.tasks).toBeGreaterThan(0);
    expect(work.warnings).toContainEqual(
      expect.stringContaining(`${work.omitted.tasks} more tasks not listed`),
    );
    expect(saved.expansion).toMatchObject({
      tasks: 'cleo session board --lead --crash-checkpoint --cursor tasks',
      prs: 'cleo review links',
      workers: 'cleo session board --lead --crash-checkpoint --cursor workers',
    });
    // Those reads list everything, in the same order.
    const claims = await readLeadCheckpointItems(env.tempDir, 'tasks');
    const records = await readLeadCheckpointItems(env.tempDir, 'workers');
    expect([claims.total, records.total]).toEqual([66, 18]);
    expect(claims.items.slice(0, saved.tasks.length)).toMatchObject(
      saved.tasks.map(({ id }) => ({ id })),
    );
    // Nothing changed, so an omitted item must not look like a change.
    const nowMs = Date.parse(saved.at) + 1000;
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { nowMs })).toBe('throttled');

    // More own claims than fit: the omitted ones are named as the lead's.
    for (const id of others) await claim(id, LEAD, '23');
    await saveAction('Merge PR #430 on green');
    const crowded = await readLeadCrashCheckpoint(env.tempDir);
    expect(crowded?.prs.length).toBeGreaterThanOrEqual(5);
    expect(crowded?.workers.length).toBeGreaterThanOrEqual(4);
    expect(crowded?.omitted.ownTasks).toBeGreaterThan(0);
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

  it('keeps the omitted mail and PR head counts until a probe lists them again', async () => {
    const mail = Array.from({ length: 60 }, (_, i) => ({
      id: `01MAIL${i}`,
      from: 'reviewer',
      subject: 'Review requested for one more pull request',
    }));
    const heads = Array.from({ length: 80 }, (_, i) => ({ number: 500 + i, headRefOid: HEAD }));
    await saveAction();
    const refresh = (readMail: () => Promise<typeof mail>) =>
      refreshLeadCrashCheckpoint(env.tempDir, LEAD, {
        external: true,
        force: true,
        reader: { readPrHeads: async () => heads, readMail },
      });
    /** Items shown plus items omitted, for both external sections. */
    const totals = async () => {
      const saved = await readLeadCrashCheckpoint(env.tempDir);
      if (!saved) throw new Error('no checkpoint was saved');
      expect(saved.omitted.mail).toBeGreaterThan(0);
      expect(saved.omitted.openPrHeads).toBeGreaterThan(0);
      return [
        saved.mail.length + saved.omitted.mail,
        saved.openPrHeads.length + saved.omitted.openPrHeads,
      ];
    };
    expect(await refresh(async () => mail)).toBe('refreshed');
    expect(await totals()).toEqual([60, 80]);
    // A note save, a local refresh and a failed probe list neither again.
    await saveAction('Next action');
    expect(await totals()).toEqual([60, 80]);
    expect(await refreshLeadCrashCheckpoint(env.tempDir, LEAD, { force: true })).toBe('refreshed');
    expect(await totals()).toEqual([60, 80]);
    await refresh(async () => Promise.reject(new Error('mailbox down')));
    expect(await totals()).toEqual([60, 80]);
    // Read and acked mail is resolved, so its count goes.
    await refresh(async () => []);
    expect(await readLeadCrashCheckpoint(env.tempDir)).toMatchObject({
      mail: [],
      omitted: { mail: 0 },
    });
  });

  it('a plain save is not dirty, also when the continuation is claimed and its note clipped', async () => {
    const isDirty = async () => (await readLeadCrashCheckpoint(env.tempDir))?.dirty ?? false;
    await saveAction();
    expect(await isDirty()).toBe(false);
    await env.accessor.updateTaskFields('T1', {
      claimedBySession: LEAD,
      claimedByAgent: 'lead',
      claimedAt: '2026-12-24T00:00:00.000Z',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
    });
    for (const action of ['Merge PR #430', 'x'.repeat(400)]) {
      await saveAction(action);
      await heartbeatProjectSession(env.tempDir, LEAD);
      expect(await isDirty()).toBe(false);
    }
    // A later note on a claimed task is a change the checkpoint does not hold.
    await updateTask({ taskId: 'T3', notes: 'late progress' }, env.tempDir, env.accessor);
    await heartbeatProjectSession(env.tempDir, LEAD);
    expect(await isDirty()).toBe(true);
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
    // The same wait lives in the checkpoint when it fits and on the board otherwise.
    const unknown = { state: 'unknown', read: 'cleo session board --lead --crash-checkpoint' };
    expect(without).toMatchObject({ ownerWait: unknown });
    if (checkpointAge) expect(checkpointAge.ownerWait).toEqual(unknown);
    expect(checkpointAge ? { ...rest, ownerWait: checkpointAge.ownerWait } : rest).toEqual(without);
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

  it('T15996 T16198 warns at both automatic queue limits and never presents a partial save as current', async () => {
    await updateTask({ taskId: 'T2', notes: 'See the PR links' }, env.tempDir, env.accessor);
    const nodes = [430, 431].map((number) => ({ number, headRefOid: HEAD }));
    vi.spyOn(await import('../../tasks/merge-train.js'), 'runMergeTrainGh').mockImplementation(
      async () =>
        JSON.stringify({
          data: {
            repository: {
              id: 'repo',
              p430: { number: 430, state: 'OPEN', headRefOid: nodes[0]!.headRefOid },
              pullRequests: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
            },
          },
        }),
    );
    const save = async (length: number) => {
      drainWarnings();
      const { task } = await saveAction('Δ'.padEnd(length, 'x'));
      const stored = task.notes!.at(-1)!;
      const warning = drainWarnings()?.find((entry) => entry.code === 'W_CHECKPOINT_QUEUE');
      expect(stored).toContain('review pending');
      return { stored, warning, limit: length + 5120 - Buffer.byteLength(JSON.stringify(stored)) };
    };
    const full = await save(1);
    expect(full.stored).toContain('"savedPrQueue"');
    expect((await save(full.limit)).warning).toBeUndefined();
    const reduced = await save(full.limit + 1);
    expect(reduced.stored).not.toContain('"savedPrQueue"');
    expect(reduced.stored).toContain('"headsDigest"');
    expect(reduced.warning?.message).toMatch(/2 PRs.*5120.*comparison retained.*shorten.*--note/i);
    const check = async () => {
      const briefing = await computeBriefing(env.tempDir);
      const preview = briefing.resume?.projectAnchors.continuation?.latestNote;
      expect(preview?.lead?.cli).toBe('cleo session board --lead --prs');
      expect(preview?.handoffState).not.toBe('current');
      for (const prs of [false, true]) {
        const page = await readResumeLead(env.tempDir, false, prs);
        expect(page.handoffState).not.toBe('current');
        if (prs) expect(page.openPrHeads).toEqual(nodes);
      }
      const resume = await computeLeadContinuity(env.tempDir, { mbx: false, prs: true });
      expect(resume?.status).not.toBe('checked');
      expect(resume?.prs.heads).toEqual(nodes);
    };
    await check();
    expect((await save(reduced.limit)).stored).toContain('"headsDigest"');
    const bare = await save(reduced.limit + 1);
    expect(bare.stored).not.toContain('"headsDigest"');
    expect(bare.warning?.message).toMatch(/2 PRs.*5120.*comparison omitted.*shorten.*--note/i);
    await check();
    const last = await save(bare.limit);
    await expect(save(bare.limit + 1)).rejects.toMatchObject({
      codeName: 'E_CHECKPOINT_TOO_LARGE',
      details: { bytes: 5121, limitBytes: 5120 },
    });
    expect((await env.accessor.loadSingleTask('T1'))?.notes?.at(-1)).toBe(last.stored);

    drainWarnings();
    const hold = 'review pending' + 'x'.repeat(full.limit);
    const long = await updateTask(
      { taskId: 'T1', notes: 'Go', checkpointPr: 430, checkpointBlockers: [hold] },
      env.tempDir,
      env.accessor,
    );
    expect(long.task.notes!.at(-1)).toContain(hold);
    expect(drainWarnings()?.find((w) => w.code === 'W_CHECKPOINT_QUEUE')?.message).toMatch(
      /keep every hold in --blocker.*shorten repeated explanations/i,
    );
    nodes[0]!.headRefOid = 'b'.repeat(40);
    const moved = await computeBriefing(env.tempDir, { prs: true });
    expect(moved.resume?.projectAnchors.continuation?.latestNote?.handoffState).toBe('drifted');
    nodes[0]!.headRefOid = HEAD;
    for (let number = 432; number < 530; number++) nodes.push({ number, headRefOid: HEAD });
    const huge = await save(1);
    expect(huge.warning?.message).toMatch(/100 PRs.*cannot fit.*cleo session board --lead --prs/);
    expect(huge.warning?.message).not.toContain('Shorten');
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

  it('T16198 distinguishes merged and ambiguous receipts without replacing the prior action', async () => {
    const { task } = await saveAction();
    await linkTaskPr(
      env.tempDir,
      { taskId: 'T2', prNumber: 432 },
      { readPr: async () => ({ headSha: HEAD, state: 'MERGED', ciState: 'success' }) },
    );
    await expect(
      updateTask(
        { taskId: 'T1', notes: 'Review PR #432', checkpointPr: 432 },
        env.tempDir,
        env.accessor,
      ),
    ).rejects.toThrow(/link on T2 is MERGED/);
    const { projectId } = JSON.parse(
      readFileSync(join(env.cleoDir, 'project-info.json'), 'utf8'),
    ) as { projectId: string };
    writeProjectResumeAnchors(env.tempDir, projectId, {
      schemaVersion: 1,
      projectId,
      rootTaskIds: ['T2', 'T3'],
      source: { kind: 'task', id: 'T2' },
      continuation: { kind: 'task', id: 'T1' },
    });
    await linkTaskPr(
      env.tempDir,
      { taskId: 'T3', prNumber: 430 },
      { readPr: async () => ({ headSha: HEAD, state: 'OPEN', ciState: 'success' }) },
    );
    await expect(saveAction('Wait for PR #430')).rejects.toThrow(/Multiple roots have links/);
    expect((await env.accessor.loadSingleTask('T1'))?.notes).toEqual(task.notes);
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
