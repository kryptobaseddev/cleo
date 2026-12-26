/**
 * Scheduled GC by policy (T15069): safe-auto classes are archived to the GC
 * trash with intent-first receipts, only when the owner is proven gone;
 * expired trash is purged; the run is bounded and recorded; claims are
 * scoped; and needs-approval findings become one owner question whose
 * approved items are applied one by one across runs.
 *
 * @task T15069
 */

import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DisposeWorktreeOptions, DisposeWorktreeResult } from '@cleocode/contracts';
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
  GC_APPROVE_OPTION,
  GC_CLASS_POLICY,
  GC_KEEP_OPTION,
  type GcReceipt,
  type GcReceiptIntent,
  readScheduledGcState,
  runScheduledGc,
} from '../scheduled.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let base: string;
let home: string;
let tempRoot: string;
let scratchRoot: string;

/** Set the mtime of a path (not following a symlink's target) `ageMs` in the past. */
function age(path: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
}

/** Make a symlink last changed `ageMs` ago (the link itself, not its target). */
function oldLink(target: string, path: string, ageMs: number): void {
  symlinkSync(target, path);
  const t = new Date(Date.now() - ageMs);
  lutimesSync(path, t, t);
}

/** Make a directory holding one file, both last changed `ageMs` ago. */
function oldDir(path: string, ageMs: number): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'data.txt'), 'x'.repeat(100));
  age(join(path, 'data.txt'), ageMs);
  age(path, ageMs);
}

/** A scratch dir with its registry record (`pid`, `pidStart`, expired). */
function scratchDir(name: string, pid: number, pidStart: string): string {
  const dir = join(scratchRoot, name);
  oldDir(dir, HOUR);
  writeFileSync(
    `${dir}.json`,
    JSON.stringify({
      schemaVersion: 1,
      owner: 'test',
      purpose: 'gc',
      pid,
      host: hostname(),
      createdAt: new Date(Date.now() - 2 * DAY).toISOString(),
      expiresAt: new Date(Date.now() - DAY).toISOString(),
      pidStart,
    }),
  );
  return dir;
}

/** The receipt log, one object per line. */
function receiptLog(): Array<GcReceipt | GcReceiptIntent> {
  return readFileSync(join(home, 'gc', 'receipts.jsonl'), 'utf-8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as GcReceipt | GcReceiptIntent);
}

const dead = () => ({ alive: false, startedAt: null });
const base_ = () => ({ home, tempRoots: [tempRoot], scratchRoot, census: null, probe: dead });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-gc-scheduled-test-'));
  home = join(base, 'home');
  tempRoot = join(base, 'tmp');
  scratchRoot = join(base, 'scratch');
  mkdirSync(tempRoot, { recursive: true });
  mkdirSync(scratchRoot, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('scheduled GC: safe-auto classes', () => {
  it('gives every class a policy, and no class that can lose work is safe-auto', () => {
    for (const rule of Object.values(GC_CLASS_POLICY)) {
      expect(['safe-auto', 'needs-approval']).toContain(rule.policy);
    }
    expect(GC_CLASS_POLICY['unproven-terminal-worktree'].policy).toBe('needs-approval');
  });

  it('archives an unrecorded temp dir only after 24 h idle, with an intent line before its receipt', async () => {
    const stale = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}stale`);
    const recent = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}recent`);
    const touched = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}touched`);
    const foreign = join(tempRoot, 'not-cleo-dir');
    oldDir(stale, 2 * DAY);
    oldDir(recent, 3 * HOUR); // past the 2 h temp age, not idle for 24 h
    oldDir(touched, 2 * DAY);
    writeFileSync(join(touched, 'live.txt'), 'still written'); // a deep change keeps it
    age(touched, 2 * DAY);
    oldDir(foreign, 3 * DAY);

    const run = await runScheduledGc(base_());
    expect(run?.applied.map((r) => r.path)).toEqual([stale]);
    const receipt = run?.applied[0] as GcReceipt;
    expect(receipt).toMatchObject({ phase: 'done', class: 'expired-temp' });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(receipt.archivedTo as string, 'data.txt'))).toBe(true);
    expect(receipt.undo).toContain(receipt.archivedTo as string);
    for (const kept of [recent, touched, foreign]) expect(existsSync(kept)).toBe(true);

    const log = receiptLog();
    expect(log.map((l) => l.phase)).toEqual(['intent', 'done']);
    expect(log[0]?.id).toBe(receipt.id);
    expect(readScheduledGcState(home).lastRun?.runId).toBe(run?.runId);
  });

  it('archives a scratch dir only when its recorded owner is dead or its pid reused, never a live owner', async () => {
    const goneOwner = scratchDir('gone', 101, 'Mon Dec 1 00:00:00 2026');
    const liveOwner = scratchDir('live', 202, 'Mon Dec 1 00:00:00 2026');
    const reused = scratchDir('reused', 303, 'Mon Dec 1 00:00:00 2026');
    const probe = (pid: number) =>
      pid === 101
        ? { alive: false, startedAt: null }
        : {
            alive: true,
            startedAt: pid === 202 ? 'Mon Dec 1 00:00:00 2026' : 'Tue Dec 2 00:00:00 2026',
          };

    const run = await runScheduledGc({ ...base_(), probe });
    expect(run?.applied.map((r) => r.path).sort()).toEqual([goneOwner, reused].sort());
    expect(existsSync(liveOwner) && existsSync(`${liveOwner}.json`)).toBe(true);
    const archived = run?.applied.find((r) => r.path === goneOwner)?.archivedTo as string;
    expect(existsSync(`${archived}.json`)).toBe(true); // the record travels with it
    expect(existsSync(`${goneOwner}.json`)).toBe(false);
  });

  it('never follows a symlink: a symlinked entry is skipped and a link target is left intact', async () => {
    const outside = join(base, 'outside');
    oldDir(outside, 3 * DAY);
    const linkEntry = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}link`);
    symlinkSync(outside, linkEntry);
    const fresh = join(base, 'fresh-target');
    mkdirSync(fresh);
    writeFileSync(join(fresh, 'new.txt'), 'new');
    const holder = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}holder`);
    oldDir(holder, 2 * DAY);
    oldLink(fresh, join(holder, 'to-fresh'), 2 * DAY);
    age(holder, 2 * DAY);

    const run = await runScheduledGc(base_());
    // The link's fresh target does not make the holder look live, and is not moved.
    expect(run?.applied.map((r) => r.path)).toEqual([holder]);
    expect(lstatSync(linkEntry).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'data.txt'), 'utf-8')).toHaveLength(100);
    expect(readFileSync(join(fresh, 'new.txt'), 'utf-8')).toBe('new');
    const archived = run?.applied[0]?.archivedTo as string;
    expect(lstatSync(join(archived, 'to-fresh')).isSymbolicLink()).toBe(true);
  });

  it('copies into the trash across filesystems (EXDEV), then removes; symlinks stay links', async () => {
    const stale = join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}tmpfs`);
    oldDir(stale, 2 * DAY);
    oldLink('/nonexistent-target', join(stale, 'dangling'), 2 * DAY);
    age(stale, 2 * DAY);
    const exdev = (): void => {
      throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    };

    const run = await runScheduledGc({ ...base_(), rename: exdev });
    const receipt = run?.applied[0] as GcReceipt;
    expect(receipt).toMatchObject({ class: 'expired-temp', path: stale });
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(join(receipt.archivedTo as string, 'data.txt'), 'utf-8')).toHaveLength(100);
    expect(lstatSync(join(receipt.archivedTo as string, 'dangling')).isSymbolicLink()).toBe(true);
    expect(run?.archivedBytes).toBe(receipt.bytes);
  });

  it('stops at the item cap and marks the run partial; the rest wait for the next run', async () => {
    for (const n of [1, 2, 3])
      oldDir(join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}cap${n}`), 2 * DAY);
    const first = await runScheduledGc({ ...base_(), maxItems: 2, ignoreClaim: true });
    expect(first?.applied).toHaveLength(2);
    expect(first?.partial).toBe(true);
    const second = await runScheduledGc({ ...base_(), maxItems: 2, ignoreClaim: true });
    expect(second?.applied).toHaveLength(1);
    expect(second?.partial).toBe(false);
  });

  it('stops at its deadline and marks the run partial', async () => {
    oldDir(join(tempRoot, `${VITEST_FORK_SANDBOX_PREFIX}late`), 3 * DAY);
    const run = await runScheduledGc({ ...base_(), ignoreClaim: true, deadline: Date.now() - 1 });
    expect(run?.partial).toBe(true);
    expect(run?.applied).toHaveLength(0);
  });

  it('purges trash past its TTL and counts it as freed', async () => {
    const expired = join(home, 'gc', 'trash', 'gc-old-run');
    oldDir(expired, 8 * DAY);
    const run = await runScheduledGc({ ...base_(), tempRoots: [], ignoreClaim: true });
    expect(run?.applied.map((r) => r.class)).toEqual(['expired-trash']);
    expect(run?.applied[0]?.undo).toBeNull();
    expect(run?.freedBytes).toBeGreaterThan(0);
    expect(existsSync(expired)).toBe(false);
  });

  it("scopes its claims: a run with no project never takes a project's turn", async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    expect(await runScheduledGc(base_())).not.toBeNull();
    expect(await runScheduledGc(base_())).toBeNull();
    // The machine claim is spent, but the project's approvals still get their run.
    const projectRun = await runScheduledGc({ ...base_(), projectRoot: project });
    expect(projectRun).not.toBeNull();
    expect(projectRun?.approval.state).toBe('none');
    expect(await runScheduledGc({ ...base_(), projectRoot: project })).toBeNull();
  });
});

describe('scheduled GC: needs-approval findings', () => {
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

  /** A census that kept the given worktrees of done tasks in the test project. */
  function census(taskIds: string[]): CensusRecord {
    const now = new Date().toISOString();
    return {
      schemaVersion: 2,
      mode: 'apply',
      startedAt: now,
      finishedAt: now,
      machineRoot: join(base, 'worktrees'),
      applyProjects: [env.tempDir],
      counts: { active: 0, redundant: 0, keep: taskIds.length, unknown: 0 },
      apparentBytes: 4096 * taskIds.length,
      reclaimedApparentBytes: 0,
      dfFreeBefore: null,
      dfFreeAfter: null,
      dfDelta: null,
      kept: [],
      rows: taskIds.map((taskId) => ({
        project: env.tempDir,
        projectHash: 'abc',
        path: join(base, 'worktrees', 'abc', taskId),
        taskId,
        category: 'keep' as const,
        keepReason: 'unpushed commits',
        apparentBytes: 4096,
        taskStatus: 'done',
        createdAt: null,
        gitLocked: false,
        taskLocked: false,
        dirtyFiles: 0,
        nodeModules: 'absent' as const,
        nodeModulesBytes: 0,
      })),
      partial: false,
      projects: [],
      orphanFolders: [],
      pnpmStore: null,
    };
  }

  const run = (extra: object, taskIds: string[]) =>
    runScheduledGc({
      home,
      tempRoots: [],
      scratchRoot,
      census: census(taskIds),
      ignoreClaim: true,
      projectRoot: env.tempDir,
      ...extra,
    });

  it('asks the owner once, never applies before an answer, and honours "keep"', async () => {
    const first = await run({}, ['T001']);
    expect(first?.approval).toMatchObject({ state: 'asked', items: 1 });
    expect(first?.applied).toHaveLength(0);
    const decisionId = first?.approval.decisionId as string;
    expect((await listOpenOwnerQuestions(env.tempDir)).map((q) => q.decisionId)).toContain(
      decisionId,
    );
    expect((await run({}, ['T001']))?.approval).toMatchObject({ state: 'pending', decisionId });

    await answerOwner(
      env.tempDir,
      { decisionId, option: GC_KEEP_OPTION },
      { CLEO_SESSION_ID: OWNER },
    );
    const third = await run({}, ['T001']);
    expect(third?.approval).toMatchObject({ state: 'kept', decisionId });
    expect(third?.applied).toHaveLength(0);
    expect((await run({}, ['T001']))?.approval.state).toBe('none');
  });

  it('applies approved items one by one within the cap, keeping the rest approved, with intent-first receipts', async () => {
    const ids = ['T001', 'T002', 'T003'];
    for (const id of ids.slice(0, 2))
      mkdirSync(join(base, 'worktrees', 'abc', id), { recursive: true });
    // T003 is already gone: a run killed after its disposal and before its receipt.
    const disposed: string[] = [];
    const dispose = (opts: DisposeWorktreeOptions): DisposeWorktreeResult => {
      expect(opts.force).toBe(true);
      disposed.push(opts.worktreePath);
      rmSync(opts.worktreePath, { recursive: true, force: true });
      return {
        worktreePath: opts.worktreePath,
        removed: true,
        archive: {
          worktreePath: opts.worktreePath,
          taskId: opts.taskId,
          reason: opts.reason,
          branch: null,
          head: null,
          archiveRef: `refs/cleo/archive/${opts.taskId}`,
          archiveSha: 'a'.repeat(40),
          patchPath: '/archive/x.patch',
          receiptPath: '/archive/x.json',
          createdAt: new Date().toISOString(),
          restore: `git worktree add <dir> refs/cleo/archive/${opts.taskId}`,
        },
      };
    };
    const asked = await run({ dispose }, ids);
    const decisionId = asked?.approval.decisionId as string;
    await answerOwner(
      env.tempDir,
      { decisionId, option: GC_APPROVE_OPTION },
      { CLEO_SESSION_ID: OWNER },
    );

    const first = await run({ dispose, maxItems: 2 }, ids);
    expect(first?.approval).toMatchObject({ state: 'applying', decisionId, items: 2 });
    expect(first?.partial).toBe(true);
    expect(first?.applied.map((r) => r.archivedTo)).toEqual([
      'refs/cleo/archive/T001',
      'refs/cleo/archive/T002',
    ]);
    expect(first?.freedBytes).toBe(8192);
    // The third item stays approved, not dropped and not re-asked.
    const open = Object.values(readScheduledGcState(home).approvals);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ decisionId, approved: true });
    expect(open[0]?.items.map((i) => i.taskId)).toEqual(['T003']);

    const second = await run({ dispose, maxItems: 2 }, ids);
    expect(second?.approval).toMatchObject({ state: 'applied', decisionId, items: 1 });
    expect(second?.applied[0]).toMatchObject({ taskId: 'T003', recovered: true });
    expect(second?.partial).toBe(false);
    expect(readScheduledGcState(home).approvals).toEqual({});
    expect(disposed).toHaveLength(2);

    const log = receiptLog();
    for (const done of log.filter((l) => l.phase === 'done')) {
      const at = log.findIndex((l) => l.id === done.id);
      expect(log[at]?.phase).toBe('intent');
    }
  });
});
