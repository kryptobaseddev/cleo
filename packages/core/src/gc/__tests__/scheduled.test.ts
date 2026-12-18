/**
 * Scheduled GC by policy (T15069): safe-auto classes are archived to the GC
 * trash with receipts, expired trash is purged, the run is bounded and
 * recorded, and needs-approval findings become one owner question.
 *
 * @task T15069
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CensusRecord } from '../../hygiene/census.js';
import { OWNER_SESSION_MARK } from '../../security/owner-override-auth.js';
import {
  bindTestSession,
  createTestDb,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { setSessionOwnerAuthToken } from '../../store/session-store.js';
import { answerOwner, listOpenOwnerQuestions } from '../../tasks/owner-ask.js';
import { VITEST_FORK_SANDBOX_PREFIX } from '../cleanup.js';
import {
  GC_CLASS_POLICY,
  GC_KEEP_OPTION,
  type GcReceipt,
  readScheduledGcState,
  runScheduledGc,
} from '../scheduled.js';

const DAY = 24 * 60 * 60 * 1000;
let base: string;
let home: string;
let tempRoot: string;

/** Make a directory with one file and set its mtime `ageMs` in the past. */
function oldDir(path: string, ageMs: number): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'data.txt'), 'x'.repeat(100));
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-gc-scheduled-test-'));
  home = join(base, 'home');
  tempRoot = join(base, 'tmp');
  mkdirSync(tempRoot, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('scheduled GC', () => {
  it('gives every class a policy, and no class that can lose work is safe-auto', () => {
    for (const rule of Object.values(GC_CLASS_POLICY)) {
      expect(['safe-auto', 'needs-approval']).toContain(rule.policy);
    }
    expect(GC_CLASS_POLICY['unproven-terminal-worktree'].policy).toBe('needs-approval');
  });

  it('archives expired temp dirs to the trash with receipts and an undo, keeps fresh ones', async () => {
    const stale = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}stale`);
    const fresh = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}fresh`);
    const foreign = join(tempRoot, 'not-cleo-dir');
    oldDir(stale, 3 * 60 * 60 * 1000);
    oldDir(fresh, 0);
    oldDir(foreign, 3 * DAY);

    const run = await runScheduledGc({ home, tempRoots: [tempRoot], census: null });
    expect(run).not.toBeNull();
    expect(run?.applied).toHaveLength(1);
    const receipt = run?.applied[0] as GcReceipt;
    expect(receipt).toMatchObject({ class: 'expired-temp', path: stale });
    expect(receipt.bytes).toBeGreaterThan(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(receipt.archivedTo as string)).toBe(true);
    expect(receipt.undo).toContain(receipt.archivedTo as string);
    expect(existsSync(fresh) && existsSync(foreign)).toBe(true);
    expect(run?.archivedBytes).toBe(receipt.bytes);

    const logged = readFileSync(join(home, 'gc', 'receipts.jsonl'), 'utf-8')
      .trim()
      .split('\n');
    expect(JSON.parse(logged[0] as string)).toEqual(receipt);
    expect(readScheduledGcState(home).lastRun?.runId).toBe(run?.runId);
  });

  it('runs at most once per interval unless the claim is skipped', async () => {
    expect(await runScheduledGc({ home, tempRoots: [tempRoot], census: null })).not.toBeNull();
    expect(await runScheduledGc({ home, tempRoots: [tempRoot], census: null })).toBeNull();
  });

  it('purges trash past its TTL and counts it as freed', async () => {
    const expired = join(home, 'gc', 'trash', 'gc-old-run');
    oldDir(expired, 8 * DAY);
    const run = await runScheduledGc({ home, tempRoots: [], census: null, ignoreClaim: true });
    expect(run?.applied.map((r) => r.class)).toEqual(['expired-trash']);
    expect(run?.applied[0]?.undo).toBeNull();
    expect(run?.freedBytes).toBeGreaterThan(0);
    expect(existsSync(expired)).toBe(false);
  });

  it('stops at its deadline and marks the run partial', async () => {
    oldDir(join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}late`), 3 * DAY);
    const run = await runScheduledGc({
      home,
      tempRoots: [tempRoot],
      census: null,
      ignoreClaim: true,
      deadline: Date.now() - 1,
    });
    expect(run?.partial).toBe(true);
    expect(run?.applied).toHaveLength(0);
  });
});

describe('scheduled GC needs-approval findings', () => {
  let env: TestDbEnv;
  const OWNER = 'ses_20261218000000_0000ee';

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    await bindTestSession(env, OWNER);
    const tty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    await setSessionOwnerAuthToken(OWNER, OWNER_SESSION_MARK, env.tempDir);
    Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: tty, configurable: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  /** A census that kept one worktree of a done task in the test project. */
  function census(): CensusRecord {
    const now = new Date().toISOString();
    return {
      schemaVersion: 2,
      mode: 'apply',
      startedAt: now,
      finishedAt: now,
      machineRoot: join(base, 'worktrees'),
      applyProjects: [env.tempDir],
      counts: { active: 0, redundant: 0, keep: 1, unknown: 0 },
      apparentBytes: 4096,
      reclaimedApparentBytes: 0,
      dfFreeBefore: null,
      dfFreeAfter: null,
      dfDelta: null,
      kept: [],
      rows: [
        {
          project: env.tempDir,
          projectHash: 'abc',
          path: join(base, 'worktrees', 'abc', 'T001'),
          taskId: 'T001',
          category: 'keep',
          keepReason: 'unpushed commits',
          apparentBytes: 4096,
          taskStatus: 'done',
          createdAt: null,
          gitLocked: false,
          taskLocked: false,
          dirtyFiles: 0,
          nodeModules: 'absent',
          nodeModulesBytes: 0,
        },
      ],
      partial: false,
      projects: [],
      orphanFolders: [],
      pnpmStore: null,
    };
  }

  it('asks the owner once, never applies before an answer, and honours "keep"', async () => {
    const opts = {
      home,
      tempRoots: [],
      census: census(),
      ignoreClaim: true,
      projectRoot: env.tempDir,
    };
    const first = await runScheduledGc(opts);
    expect(first?.approval).toMatchObject({ state: 'asked', items: 1 });
    expect(first?.applied).toHaveLength(0);
    const decisionId = first?.approval.decisionId as string;
    expect((await listOpenOwnerQuestions(env.tempDir)).map((q) => q.decisionId)).toContain(
      decisionId,
    );

    const second = await runScheduledGc(opts);
    expect(second?.approval).toMatchObject({ state: 'pending', decisionId });

    await answerOwner(
      env.tempDir,
      { decisionId, option: GC_KEEP_OPTION },
      { CLEO_SESSION_ID: OWNER },
    );
    const third = await runScheduledGc(opts);
    expect(third?.approval).toMatchObject({ state: 'kept', decisionId });
    expect(third?.applied).toHaveLength(0);

    // Kept paths are never asked about again.
    const fourth = await runScheduledGc(opts);
    expect(fourth?.approval.state).toBe('none');
  });
});
