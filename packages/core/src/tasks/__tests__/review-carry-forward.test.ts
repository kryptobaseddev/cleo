/**
 * A review verdict carries forward to a new PR head whose net diff did not change (T14908): a push
 * that only merges main in leaves the verdicts standing. Any change to the diff, or a diff that
 * cannot be fingerprinted, keeps them stale. The git side runs on a real temp repository.
 *
 * @task T14908
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewVerdict } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import {
  carriesOn,
  carryRowId,
  type GitRunner,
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
    prMergeBase: async () => 'e'.repeat(40),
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

  it('a different patch-id alone keeps the verdict stale', async () => {
    const headB = mergeMainIn();
    const c = await check(
      headB,
      depsAt(
        headB,
        async (_c, _p, shas) =>
          new Map(shas.map((s) => [s, fingerprint(s === headB ? 'p2' : 'p1', 'same')])),
      ),
    );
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
      prMergeBase: async () => 'e'.repeat(40),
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
    // The changed lines are the same; the context around them is not.
    expect(now.patchId).not.toBe(was.patchId);
    expect(now.contentSha256).not.toBe(was.contentSha256);
    const c = await check(headN);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['stale']);
  });

  it('a clean main merge that edits a line outside the three context lines carries', async () => {
    git('checkout', '-q', 'main');
    write('src/list.ts', LIST.replace('e = 5;', 'e = 50;'));
    commit('main edits a line further away');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '--no-edit', 'main');
    const headF = git('rev-parse', 'HEAD');
    const c = await check(headF);
    expect(c?.met).toEqual(['AC1']);
    expect(c?.carried?.[0]?.fromHeadSha).toBe(headA);
  });

  it('two concurrent checks record the carry once, and a check after many newer audit rows does not record it again', async () => {
    const headB = mergeMainIn();
    await Promise.all([check(headB), check(headB)]);
    expect(await carryRows()).toHaveLength(1);
    for (let i = 0; i < 101; i++)
      await env.accessor.appendLog({
        action: REVIEW_CARRY_FORWARD_ACTION,
        taskId: 'T001',
        actor: 'test',
        timestamp: new Date(Date.now() + 1000 + i).toISOString(),
        details: { verdictId: 'other-' + i, toHeadSha: headB, patchId: 'p' },
      });
    await check(headB);
    const rows = (await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: [REVIEW_CARRY_FORWARD_ACTION],
      limit: 1000,
    })) as { id: string }[];
    expect(rows).toHaveLength(102);
    const [stored] = await reviewVerdictsFor(env.tempDir, 'T001', 7);
    const fp = gitPatchFingerprint(repo, 'main', headB) as PatchFingerprint;
    expect(
      rows.filter((r) => r.id === carryRowId(stored?.id ?? '', headB, fp.patchId)),
    ).toHaveLength(1);
  });

  it('a carry another process recorded between the lookup and the write still counts, once', async () => {
    const headB = mergeMainIn();
    await check(headB);
    const store = await import('../../store/data-accessor.js');
    const real = await store.getTaskAccessor(env.tempDir);
    let hidden = false;
    // The first lookup by id misses (the other process had not written yet); the write then hits
    // the primary key the other process just wrote.
    const racing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== 'queryAuditLog') return Reflect.get(target, prop, receiver);
        return async (q: Parameters<typeof target.queryAuditLog>[0]) => {
          if (q.ids !== undefined && !hidden) {
            hidden = true;
            return [];
          }
          return target.queryAuditLog(q);
        };
      },
    });
    const spy = vi.spyOn(store, 'getTaskAccessor').mockResolvedValue(racing);
    const c = await check(headB);
    spy.mockRestore();
    expect(hidden).toBe(true);
    expect(c?.met).toEqual(['AC1']);
    expect(await carryRows()).toHaveLength(1);
  });

  it('a dry-run check reads the carry and writes no audit row', async () => {
    const headB = mergeMainIn();
    const [c] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      deps: depsAt(headB),
      record: false,
    });
    expect(c?.met).toEqual(['AC1']);
    expect(c?.carried).toHaveLength(1);
    expect(await carryRows()).toHaveLength(0);
  });

  it('the merge-sweep linkage check writes no carry row when read-only, and one when not', async () => {
    const headB = mergeMainIn();
    const { reviewedDirectiveLinkage } = await import('../evidence.js');
    const body = 'Closes: T001 AC1';
    expect(
      await reviewedDirectiveLinkage(7, body, headB, env.tempDir, 'T001', depsAt(headB), {
        record: false,
      }),
    ).toBe(true);
    expect(await carryRows()).toHaveLength(0);
    expect(await reviewedDirectiveLinkage(7, body, headB, env.tempDir, 'T001', depsAt(headB))).toBe(
      true,
    );
    expect(await carryRows()).toHaveLength(1);
  });

  it('the default flaky-test proof writes no carry row when read-only, and one when not', async () => {
    const headB = mergeMainIn();
    const { defaultFlakeFixProof } = await import('../../release/ci-evidence.js');
    const pr = {
      number: 7,
      mergeCommitSha: headB,
      headSha: headB,
      title: 'list --limit (T001)',
      body: 'Closes: T001 AC1',
      files: [],
    };
    const gh = () => null;
    const readOnly = defaultFlakeFixProof(env.tempDir, gh, {
      readOnly: true,
      review: depsAt(headB),
    });
    expect(await readOnly.verdictBackedTask('T001', pr, ['AC1'])).not.toBeNull();
    expect(await carryRows()).toHaveLength(0);
    const live = defaultFlakeFixProof(env.tempDir, gh, { review: depsAt(headB) });
    expect(await live.verdictBackedTask('T001', pr, ['AC1'])).not.toBeNull();
    expect(await carryRows()).toHaveLength(1);
  });

  it('a verdict behind more than a page of newer verdicts on other PRs still counts', async () => {
    const headB = mergeMainIn();
    const [stored] = await reviewVerdictsFor(env.tempDir, 'T001', 7);
    for (let i = 0; i < 150; i++)
      await env.accessor.appendLog({
        action: 'review.verdict',
        taskId: 'T001',
        actor: 'test',
        timestamp: new Date(Date.now() + 1000 + i).toISOString(),
        details: {
          ...stored,
          id: 'other-' + i,
          prNumber: 8,
          createdAt: new Date(Date.now() + 1000 + i).toISOString(),
        },
      });
    const c = await check(headB);
    expect(c?.met).toEqual(['AC1']);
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

describe('what the fingerprint sees (T14908)', () => {
  /** A branch off main with `edit` applied; returns its head. */
  function branch(name: string, edit: () => void): string {
    git('checkout', '-q', 'main');
    git('checkout', '-q', '-b', name);
    edit();
    return commit(name);
  }

  it('an empty diff has no fingerprint', () => {
    git('checkout', '-q', 'main');
    git('checkout', '-q', '-b', 'nothing');
    git('commit', '-q', '--allow-empty', '-m', 'empty');
    expect(gitPatchFingerprint(repo, 'main', git('rev-parse', 'HEAD'))).toBeNull();
  });

  it('a pure rename is fingerprinted as a delete and an add, so the new name counts', () => {
    const toX = branch('to-x', () => git('mv', 'src/other.ts', 'src/x.ts'));
    const toY = branch('to-y', () => git('mv', 'src/other.ts', 'src/y.ts'));
    const x = gitPatchFingerprint(repo, 'main', toX);
    const y = gitPatchFingerprint(repo, 'main', toY);
    // With rename detection a 100% rename has no hunk and patch-id prints nothing.
    expect(x).not.toBeNull();
    expect(y).not.toBeNull();
    expect(x?.patchId).not.toBe(y?.patchId);
    expect(x?.contentSha256).not.toBe(y?.contentSha256);
  });

  it('a mode change on top of the same edit is a different diff', () => {
    const plain = branch('plain', () => write('src/list.ts', change(10)));
    const exec = branch('exec', () => {
      write('src/list.ts', change(10));
      chmodSync(join(repo, 'src/list.ts'), 0o755);
    });
    const a = gitPatchFingerprint(repo, 'main', plain) as PatchFingerprint;
    const b = gitPatchFingerprint(repo, 'main', exec) as PatchFingerprint;
    expect(b.contentSha256).not.toBe(a.contentSha256);
  });

  it('a non-UTF-8 byte change is a different diff', () => {
    const e9 = branch('byte-e9', () =>
      writeFileSync(
        join(repo, 'src/other.ts'),
        Buffer.from('export const o = "caf\xe9";\n', 'latin1'),
      ),
    );
    const ea = branch('byte-ea', () =>
      writeFileSync(
        join(repo, 'src/other.ts'),
        Buffer.from('export const o = "caf\xea";\n', 'latin1'),
      ),
    );
    const a = gitPatchFingerprint(repo, 'main', e9) as PatchFingerprint;
    const b = gitPatchFingerprint(repo, 'main', ea) as PatchFingerprint;
    expect(a).not.toBeNull();
    expect(b.patchId).not.toBe(a.patchId);
    expect(b.contentSha256).not.toBe(a.contentSha256);
  });

  it('every diff is taken without renames, diff drivers or ignored submodules', () => {
    const seen: string[][] = [];
    const real: GitRunner = (args, cwd, input) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'latin1',
        ...(input !== undefined ? { input: Buffer.from(input, 'latin1') } : {}),
      });
    const spy: GitRunner = (args, cwd, input) => {
      seen.push(args);
      return real(args, cwd, input);
    };
    expect(gitPatchFingerprint(repo, 'main', headA, spy)).not.toBeNull();
    const diffs = seen.filter((a) => a.includes('diff'));
    expect(diffs.length).toBe(2);
    expect(diffs.map((a) => a.find((x) => /^-U\d+$/.test(x)))).toEqual(['-U3', '-U0']);
    for (const args of diffs)
      expect(args).toEqual(
        expect.arrayContaining([
          'diff.context=3',
          'diff.suppressBlankEmpty=false',
          '--diff-algorithm=myers',
          '--inter-hunk-context=0',
          '--no-renames',
          '--no-textconv',
          '--no-ext-diff',
          '--ignore-submodules=none',
        ]),
      );
  });

  it('the same insertion after context lines split differently is a different diff', () => {
    git('checkout', '-q', 'main');
    const lines = [
      'first',
      'a',
      'bc',
      'd',
      'e',
      'f',
      'g',
      'next',
      'ab',
      'c',
      'd',
      'e',
      'f',
      'g',
      'end',
    ];
    write('src/split.ts', lines.join('\n') + '\n');
    commit('split');
    const at = (n: number): string => {
      const out = [...lines];
      out.splice(n + 1, 0, 'insert');
      return out.join('\n') + '\n';
    };
    const first = branch('split-1', () => write('src/split.ts', at(3)));
    const second = branch('split-2', () => write('src/split.ts', at(10)));
    const a = gitPatchFingerprint(repo, 'main', first);
    const b = gitPatchFingerprint(repo, 'main', second);
    // git patch-id drops the line breaks between context lines, so it cannot tell these apart.
    expect(a?.patchId).toBe(b?.patchId);
    expect(a).not.toEqual(b);
  });

  it('a clone configured with no diff context still tells an insertion at the top from one at the end', () => {
    git('config', 'diff.context', '0');
    const top = branch('top', () => write('src/list.ts', 'export const z = 0;\n' + LIST));
    const end = branch('end', () => write('src/list.ts', LIST + 'export const z = 0;\n'));
    const a = gitPatchFingerprint(repo, 'main', top);
    const b = gitPatchFingerprint(repo, 'main', end);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a?.patchId).not.toBe(b?.patchId);
  });

  it('a final newline does not count as an extra blank line when placing a hunk', async () => {
    git('checkout', '-q', 'main');
    const block = ['one', 'two', 'three', 'four', 'five'];
    const text = [...block, '', ...block].join('\n') + '\n';
    write('src/eof.ts', text);
    commit('eof');
    const pr = branch('eof-pr', () => write('src/eof.ts', text.replace('three\n', 'three\nadd\n')));
    git('checkout', '-q', 'main');
    write('src/other.ts', 'export const o = 3;\n');
    commit('main moves again');
    git('checkout', '-q', 'eof-pr');
    git('merge', '-q', '--no-edit', 'main');
    const merged = git('rev-parse', 'HEAD');
    const a = gitPatchFingerprint(repo, 'main', pr);
    expect(a).not.toBeNull();
    expect(gitPatchFingerprint(repo, 'main', merged)).toEqual(a);
  });

  it('a clean main merge that only drops the final newline after the context still carries', async () => {
    git('checkout', '-q', 'main');
    write('src/nl.ts', 'one\ntwo\nthree\nfour\nfive\n');
    commit('nl');
    const pr = branch('nl-pr', () => write('src/nl.ts', 'one\ntwo\ninsert\nthree\nfour\nfive\n'));
    git('checkout', '-q', 'main');
    write('src/nl.ts', 'one\ntwo\nthree\nfour\nfive');
    commit('main drops the final newline');
    git('checkout', '-q', 'nl-pr');
    git('merge', '-q', '--no-edit', 'main');
    const merged = git('rev-parse', 'HEAD');
    const a = gitPatchFingerprint(repo, 'main', pr);
    expect(a).not.toBeNull();
    expect(gitPatchFingerprint(repo, 'main', merged)).toEqual(a);
  });

  it('a non-ASCII path names its own blob: a relocation in it is caught, a clean merge carries', async () => {
    const block = Array.from({ length: 6 }, () => '  step();').join('\n');
    const twice = 'function a() {\n' + block + '\n}\nfunction b() {\n' + block + '\n}\n';
    git('checkout', '-q', 'main');
    write('src/café.ts', twice);
    write('src/cafÃ©.ts', 'function c() {\n' + block + '\n}\n');
    commit('accented files');
    const inA = branch('acc-a', () =>
      write(
        'src/café.ts',
        twice.replace(
          '  step();\n  step();\n  step();\n',
          '  step();\n  step();\n  step();\n  kill();\n',
        ),
      ),
    );
    expect(gitPatchFingerprint(repo, 'main', inA)).toBeNull();
    const edit = branch('acc-edit', () =>
      write('src/café.ts', twice.replace('function b() {', 'function b() {\n  start();')),
    );
    git('checkout', '-q', 'main');
    write('src/other.ts', 'export const o = 4;\n');
    commit('main moves once more');
    git('checkout', '-q', 'acc-edit');
    git('merge', '-q', '--no-edit', 'main');
    const merged = git('rev-parse', 'HEAD');
    const a = gitPatchFingerprint(repo, 'main', edit);
    expect(a).not.toBeNull();
    expect(gitPatchFingerprint(repo, 'main', merged)).toEqual(a);
  });

  it('a missing final newline is a different diff', () => {
    git('checkout', '-q', 'main');
    write('src/last.ts', 'old\n');
    commit('last');
    const withNl = branch('nl', () => write('src/last.ts', 'new\n'));
    const withoutNl = branch('no-nl', () => write('src/last.ts', 'new'));
    const a = gitPatchFingerprint(repo, 'main', withNl) as PatchFingerprint;
    const b = gitPatchFingerprint(repo, 'main', withoutNl) as PatchFingerprint;
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b.contentSha256).not.toBe(a.contentSha256);
  });

  it('a pre-image that matches another place up to whitespace is ambiguous', () => {
    const block = (indent: string): string =>
      Array.from({ length: 6 }, (_, i) => indent + 'step(' + i + ');').join('\n');
    git('checkout', '-q', 'main');
    write(
      'src/ws.ts',
      'function a() {\n' + block('  ') + '\n}\nfunction b() {\n' + block('    ') + '\n}\n',
    );
    commit('ws blocks');
    const inA = branch('ws-a', () =>
      write(
        'src/ws.ts',
        'function a() {\n' +
          block('  ').replace('step(2);', 'step(2);\n  kill();') +
          '\n}\nfunction b() {\n' +
          block('    ') +
          '\n}\n',
      ),
    );
    expect(gitPatchFingerprint(repo, 'main', inA)).toBeNull();
  });

  it('a path with a space is fingerprinted', () => {
    const spaced = branch('spaced', () => write('src/with space.ts', LIST));
    git('checkout', '-q', 'main');
    write('src/with space.ts', LIST);
    commit('spaced file on main');
    const edit = branch('spaced-edit', () => write('src/with space.ts', change(10)));
    expect(spaced).not.toBe('');
    expect(gitPatchFingerprint(repo, 'main', edit)).not.toBeNull();
  });

  it('the same line in a different file is a different diff', () => {
    const inList = branch('in-list', () => write('src/list.ts', LIST + 'export const z = 0;\n'));
    const inOther = branch('in-other', () =>
      write('src/other.ts', 'export const o = 1;\nexport const z = 0;\n'),
    );
    const a = gitPatchFingerprint(repo, 'main', inList) as PatchFingerprint;
    const b = gitPatchFingerprint(repo, 'main', inOther) as PatchFingerprint;
    expect(b.patchId).not.toBe(a.patchId);
    expect(b.contentSha256).not.toBe(a.contentSha256);
  });

  it('a textconv driver or a submodule setting in the clone does not change the fingerprint', () => {
    const before = gitPatchFingerprint(repo, 'main', headA);
    expect(before).not.toBeNull();
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '*.ts diff=upper\n');
    git('config', 'diff.upper.textconv', 'tr a-z A-Z');
    git('config', 'diff.ignoreSubmodules', 'all');
    expect(gitPatchFingerprint(repo, 'main', headA)).toEqual(before);
  });

  it('the same line added to a different one of several identically framed blocks is a different diff', () => {
    const body = Array.from({ length: 6 }, () => '  step();').join('\n');
    const blocks = Array.from(
      { length: 6 },
      (_, i) => 'function f' + i + '() {\n' + body + '\n}\n',
    );
    const file = blocks.join('\n');
    git('checkout', '-q', 'main');
    write('src/blocks.ts', file);
    commit('blocks');
    /** Insert the kill in the middle of block `n`. */
    const withKill = (n: number): string =>
      blocks
        .map((b, i) =>
          i === n
            ? b.replace(
                '  step();\n  step();\n  step();\n',
                '  step();\n  step();\n  step();\n  process.kill(pid, "SIGKILL");\n',
              )
            : b,
        )
        .join('\n');
    const in3 = branch('kill-3', () => write('src/blocks.ts', withKill(3)));
    const in4 = branch('kill-4', () => write('src/blocks.ts', withKill(4)));
    const a = gitPatchFingerprint(repo, 'main', in3) as PatchFingerprint;
    const b = gitPatchFingerprint(repo, 'main', in4) as PatchFingerprint;
    // The hunk's pre-image matches six places in the file: the change cannot be placed, so it
    // never carries (patch-id and the changed lines alone could not tell block 3 from block 4).
    expect(a).toBeNull();
    expect(b).toBeNull();
  });
});

describe('a carried verdict on the new head (T14908)', () => {
  it('an unmet carried to the new head can be answered by id there by another reviewer', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'agent-two');
    await bindTestSession(env, 'ses_20261110000000_b0b0b0');
    const packetA = await buildReviewPacket(env.tempDir, 7, 'T001', depsAt(headA));
    const unmet = await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC1',
        verdict: 'unmet',
        reason: 'no negative-limit check',
        packetSha256: packetA.packetSha256,
      },
      { deps: depsAt(headA) },
    );
    const headB = mergeMainIn();
    expect((await check(headB))?.gaps.map((g) => g.kind)).toEqual(['unmet']);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-three');
    await bindTestSession(env, 'ses_20261110000000_c0c0c0');
    const packetB = await buildReviewPacket(env.tempDir, 7, 'T001', depsAt(headB));
    await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC1',
        verdict: 'met',
        reason: 'the check is there after all',
        packetSha256: packetB.packetSha256,
        answers: unmet.id,
      },
      { deps: depsAt(headB) },
    );
    expect((await check(headB))?.met).toEqual(['AC1']);
  });

  it('a carried unmet that still blocks a later met from another reviewer is shown as carried', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'agent-two');
    await bindTestSession(env, 'ses_20261110000000_b0b0b0');
    const packetA = await buildReviewPacket(env.tempDir, 7, 'T001', depsAt(headA));
    const unmet = await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC1',
        verdict: 'unmet',
        reason: 'no negative-limit check',
        packetSha256: packetA.packetSha256,
      },
      { deps: depsAt(headA) },
    );
    const headB = mergeMainIn();
    vi.stubEnv('CLEO_AGENT_ID', 'agent-three');
    await bindTestSession(env, 'ses_20261110000000_c0c0c0');
    const packetB = await buildReviewPacket(env.tempDir, 7, 'T001', depsAt(headB));
    await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC1',
        verdict: 'met',
        reason: 'looks fine to me',
        packetSha256: packetB.packetSha256,
      },
      { deps: depsAt(headB) },
    );
    const c = await check(headB);
    expect(c?.gaps.map((g) => g.kind)).toEqual(['unmet']);
    expect(c?.carried?.map((x) => x.verdictId)).toContain(unmet.id);
  });

  it('carriesOn lists every carried verdict on the head, per criterion, in order', () => {
    const at = (id: string, ac: string, createdAt: string, from?: string): ReviewVerdict => ({
      id,
      taskId: 'T001',
      ac,
      acId: 'T001-' + ac,
      prNumber: 7,
      headSha: 'b'.repeat(40),
      verdict: 'met',
      reason: 'r',
      reviewer: { sessionId: 'ses_r', agentId: null },
      authors: { sessionIds: ['ses_author'], agentIds: [] },
      packetSha256: 'x'.repeat(64),
      createdAt,
      ...(from ? { carriedFrom: { headSha: from, patchId: 'p', contentSha256: 'c' } } : {}),
    });
    const verdicts = [
      at('v1', 'AC1', '2026-12-01T00:00:00Z', 'a'.repeat(40)),
      at('v2', 'AC2', '2026-12-01T00:00:00Z', 'a'.repeat(40)),
      at('v3', 'AC2', '2026-12-02T00:00:00Z'),
    ];
    expect(carriesOn(verdicts, ['AC1', 'AC2'], 'b'.repeat(40)).map((c) => c.verdictId)).toEqual([
      'v1',
      'v2',
    ]);
    expect(carriesOn(verdicts, ['AC1'], 'b'.repeat(40))).toEqual([
      {
        ac: 'AC1',
        verdictId: 'v1',
        fromHeadSha: 'a'.repeat(40),
        toHeadSha: 'b'.repeat(40),
        patchId: 'p',
      },
    ]);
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
