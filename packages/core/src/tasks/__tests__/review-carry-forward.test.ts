/**
 * A review verdict carries forward to a new PR head whose net diff did not change (T14908): a push
 * that only merges main in leaves the verdicts standing. Any change to the diff, or a diff that
 * cannot be fingerprinted, keeps them stale. The git side runs on a real temp repository.
 *
 * @task T14908
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import {
  gitPatchFingerprint,
  type PatchFingerprint,
  REVIEW_CARRY_FORWARD_ACTION,
} from '../review-carry.js';
import {
  buildReviewPacket,
  checkPrReviews,
  ghReviewDeps,
  type ReviewDeps,
  recordReviewVerdict,
  reviewVerdictsFor,
} from '../review-verdict.js';

const DIFF = [
  'diff --git a/src/list.ts b/src/list.ts',
  '--- a/src/list.ts',
  '+++ b/src/list.ts',
  '@@ -1,3 +1,4 @@',
  ' export const a = 1;',
  '+export const limit = 10;',
  '',
].join('\n');

let env: TestDbEnv;
let repo: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function write(file: string, text: string): void {
  mkdirSync(join(repo, file, '..'), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function commit(message: string): string {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

/** Deps whose head is `head` and whose fingerprints come from the real repository. */
function depsAt(head: string, ids?: ReviewDeps['prPatchIds']): ReviewDeps {
  return {
    prHead: async () => head,
    prDiff: async () => DIFF,
    prCommitMessages: async () => [],
    prPatchIds:
      ids ??
      (async (_cwd, _pr, shas) =>
        new Map(shas.map((sha) => [sha, gitPatchFingerprint(repo, 'main', sha)]))),
  };
}

const LIST = [
  'export const a = 1;',
  'export const b = 2;',
  'export const c = 3;',
  'export const d = 4;',
  'export const e = 5;',
  '',
].join('\n');

/** The list file with the reviewed change: a limit and a label whose inner spacing matters. */
function change(limit: number, label = 'a b'): string {
  return LIST.replace(
    'a = 1;',
    'a = 1;\nexport const limit = ' + limit + ';\nexport const label = "' + label + '";',
  );
}

let headA: string;

beforeEach(async () => {
  vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
  repo = mkdtempSync(join(tmpdir(), 'carry-repo-'));
  git('init', '-q', '-b', 'main');
  write('src/list.ts', LIST);
  write('src/other.ts', 'export const o = 1;\n');
  commit('base');
  git('checkout', '-q', '-b', 'pr');
  write('src/list.ts', change(10));
  headA = commit('pr change');

  env = await createTestDb();
  await seedTasks(env.accessor, [
    {
      id: 'T001',
      title: 'list --limit',
      type: 'task',
      status: 'pending',
      priority: 'medium',
      createdAt: new Date().toISOString(),
    },
  ]);
  await env.accessor.transaction(async (tx) => {
    await tx.insertAcRows(
      ['list accepts a limit option'].map((text, i) => ({
        id: randomUUID(),
        taskId: 'T001',
        ordinal: i + 1,
        text,
        kind: 'text' as const,
        sourceKey: 'direct:' + (i + 1),
        targetTaskId: null,
        projection: 'legacy',
      })),
    );
  });
  await env.accessor.claimTask('T001', { sessionId: 'ses_author', agentId: null, mode: 'acquire' });
  await bindTestSession(env);
  const packet = await buildReviewPacket(env.tempDir, 7, 'T001', depsAt(headA));
  await recordReviewVerdict(
    env.tempDir,
    {
      prNumber: 7,
      taskId: 'T001',
      ac: 'AC1',
      verdict: 'met',
      reason: 'list takes a limit',
      packetSha256: packet.packetSha256,
    },
    { deps: depsAt(headA) },
  );
});

afterEach(async () => {
  await env.cleanup();
  rmSync(repo, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Main moves on (another file), and the PR branch merges it. */
function mergeMainIn(): string {
  git('checkout', '-q', 'main');
  write('src/other.ts', 'export const o = 2;\n');
  commit('main moves');
  git('checkout', '-q', 'pr');
  git('merge', '-q', '--no-edit', 'main');
  return git('rev-parse', 'HEAD');
}

async function check(head: string, deps: ReviewDeps = depsAt(head)) {
  const [c] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps });
  return c;
}

async function carryRows() {
  return (await env.accessor.queryAuditLog({
    taskIds: ['T001'],
    actions: [REVIEW_CARRY_FORWARD_ACTION],
  })) as { detailsJson: string | null }[];
}

describe('verdict carry-forward (T14908)', () => {
  it('a pure merge of main keeps the verdict, shows where it came from, audits it once and rewrites nothing', async () => {
    const headB = mergeMainIn();
    expect(headB).not.toBe(headA);
    const first = await check(headB);
    expect(first?.met).toEqual(['AC1']);
    expect(first?.gaps).toEqual([]);
    const fp = gitPatchFingerprint(repo, 'main', headB) as PatchFingerprint;
    expect(first?.carried).toEqual([
      {
        ac: 'AC1',
        verdictId: expect.any(String),
        fromHeadSha: headA,
        toHeadSha: headB,
        patchId: fp.patchId,
      },
    ]);
    // A second check records nothing more: one audit row per carry.
    await check(headB);
    const rows = await carryRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.detailsJson ?? '{}')).toMatchObject({
      taskId: 'T001',
      prNumber: 7,
      ac: 'AC1',
      fromHeadSha: headA,
      toHeadSha: headB,
      patchId: fp.patchId,
    });
    // The stored verdict still names the head the reviewer judged.
    const stored = await reviewVerdictsFor(env.tempDir, 'T001', 7);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.headSha).toBe(headA);
    expect(stored[0]).not.toHaveProperty('carriedFrom');
  });

  it('one changed line on top of the merge leaves the verdict stale', async () => {
    mergeMainIn();
    write('src/list.ts', change(11));
    const headC = commit('tweak');
    const c = await check(headC);
    expect(c?.met).toEqual([]);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
    expect(c?.carried).toBeUndefined();
    expect(await carryRows()).toHaveLength(0);
  });

  it('a whitespace-only edit, which git patch-id ignores, leaves the verdict stale', async () => {
    mergeMainIn();
    // The reviewed change with one more space inside the label: git patch-id ignores it.
    write('src/list.ts', change(10, 'a  b'));
    const headW = commit('whitespace');
    const was = gitPatchFingerprint(repo, 'main', headA) as PatchFingerprint;
    const now = gitPatchFingerprint(repo, 'main', headW) as PatchFingerprint;
    expect(now.patchId).toBe(was.patchId);
    expect(now.contentSha256).not.toBe(was.contentSha256);
    const c = await check(headW);
    expect(c?.met).toEqual([]);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
  });

  it('keeps the verdict stale when a fingerprint cannot be computed', async () => {
    const headB = mergeMainIn();
    const noOld = await check(
      headB,
      depsAt(
        headB,
        async (_c, _p, shas) =>
          new Map(shas.map((s) => [s, s === headA ? null : fingerprint('p', 'c')])),
      ),
    );
    expect(noOld?.gaps.map((g) => g.kind)).toEqual(['stale']);
    const noNew = await check(
      headB,
      depsAt(
        headB,
        async (_c, _p, shas) =>
          new Map(shas.map((s) => [s, s === headB ? null : fingerprint('p', 'c')])),
      ),
    );
    expect(noNew?.gaps.map((g) => g.kind)).toEqual(['stale']);
    const throws = await check(
      headB,
      depsAt(headB, async () => {
        throw new Error('gh failed');
      }),
    );
    expect(throws?.gaps.map((g) => g.kind)).toEqual(['stale']);
    // No dep at all, as before this fix: stale.
    const none = await check(headB, {
      prHead: async () => headB,
      prDiff: async () => DIFF,
      prCommitMessages: async () => [],
    });
    expect(none?.gaps.map((g) => g.kind)).toEqual(['stale']);
    // A commit the clone does not have has no fingerprint.
    expect(gitPatchFingerprint(repo, 'main', 'c'.repeat(40))).toBeNull();
    expect(await carryRows()).toHaveLength(0);
  });

  it('a merge whose conflict resolution changes the diff leaves the verdict stale', async () => {
    git('checkout', '-q', 'main');
    write('src/list.ts', change(99));
    commit('main edits the same lines');
    git('checkout', '-q', 'pr');
    expect(() => git('merge', '-q', '--no-edit', 'main')).toThrow();
    write('src/list.ts', change(50));
    git('add', '-A');
    git('commit', '-q', '--no-edit');
    const headM = git('rev-parse', 'HEAD');
    const c = await check(headM);
    expect(c?.met).toEqual([]);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
    expect(await carryRows()).toHaveLength(0);
  });

  it('a merge that changes a context line of the diff is stale: the patch-id differs', async () => {
    git('checkout', '-q', 'main');
    write('src/list.ts', LIST.replace('d = 4;', 'd = 40;'));
    commit('main edits a nearby line');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '--no-edit', 'main');
    const headN = git('rev-parse', 'HEAD');
    const was = gitPatchFingerprint(repo, 'main', headA) as PatchFingerprint;
    const now = gitPatchFingerprint(repo, 'main', headN) as PatchFingerprint;
    expect(now.contentSha256).toBe(was.contentSha256);
    expect(now.patchId).not.toBe(was.patchId);
    const c = await check(headN);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
  });

  it('does not carry when the audit row cannot be written', async () => {
    const headB = mergeMainIn();
    const store = await import('../../store/data-accessor.js');
    const real = await store.getTaskAccessor(env.tempDir);
    const failing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== 'appendLog') return Reflect.get(target, prop, receiver);
        return async (entry: Record<string, unknown>) => {
          if (entry['action'] === REVIEW_CARRY_FORWARD_ACTION) throw new Error('disk full');
          return target.appendLog(entry);
        };
      },
    });
    const spy = vi.spyOn(store, 'getTaskAccessor').mockResolvedValue(failing);
    const c = await check(headB);
    spy.mockRestore();
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
  });

  it('a binary change is never carried', () => {
    git('checkout', '-q', 'pr');
    writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 2, 255]));
    const head = commit('binary');
    expect(gitPatchFingerprint(repo, 'main', head)).toBeNull();
  });
});

describe('ghReviewDeps.prPatchIds (T14908)', () => {
  it('fetches the base and the PR head, then fingerprints each head against origin/<base>', async () => {
    const calls: string[][] = [];
    const deps = ghReviewDeps(
      () => 'main\n',
      (args) => {
        calls.push(args);
        throw new Error('no network');
      },
    );
    const ids = await deps.prPatchIds?.('/nowhere', 7, ['a'.repeat(40)]);
    expect(calls[0]).toEqual(['fetch', '--no-tags', 'origin', 'main', 'refs/pull/7/head']);
    // The fetch failed and git cannot compute: the head has no fingerprint.
    expect(ids?.get('a'.repeat(40))).toBeNull();
  });

  it('refuses a base ref that is not a plain branch name', async () => {
    const deps = ghReviewDeps(
      () => '--upload-pack=x',
      () => '',
    );
    const ids = await deps.prPatchIds?.('/nowhere', 7, ['a'.repeat(40)]);
    expect(ids?.size).toBe(0);
  });
});

function fingerprint(patchId: string, contentSha256: string): PatchFingerprint {
  return { patchId, contentSha256 };
}
