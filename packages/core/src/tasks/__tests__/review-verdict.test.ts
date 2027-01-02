/**
 * Independent per-AC review (T14122): the packet withholds the author's
 * account, a verdict is refused from an author or on a moved head, and the
 * judgement names missing, unmet and stale criteria.
 *
 * GitHub is a stub; the task store is a real temp store.
 *
 * @task T14122
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ReviewVerdict, Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CleoError } from '../../errors.js';
import { TERMINAL_KEY_SOURCES } from '../../sessions/terminal-identity.js';
import {
  BOUND_TEST_SESSION_ID,
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { TASK_CLAIM_DISPATCH_ACTION } from '../../store/task-claim.js';
import { claimSpawnedTask, probeSpawnHead, type SpawnHead } from '../../task-work/claims.js';
import { addTask } from '../add.js';
import {
  CONFUSABLES_DATA,
  CONFUSABLES_SOURCE_SHA256,
  CONFUSABLES_VERSION,
} from '../confusables.generated.js';
import { checkPrTaskLinkage, reviewedDirectiveLinkage } from '../evidence.js';
import { approvePr } from '../review-approve.js';
import { prCommitsDescendFrom } from '../review-carry.js';
import {
  acTextSha256,
  buildReviewPacket,
  canonicalDiff,
  checkPrReviews,
  ghReviewDeps,
  identityKey,
  judgeReviewVerdicts,
  PR_DIFF_TOO_LARGE,
  PR_MERGE_BASE_UNKNOWN,
  type ReviewDeps,
  recordReviewVerdict,
  reviewAuthors,
  reviewerIsAuthor,
  reviewVerdictsFor,
  withholdDiffPaths,
} from '../review-verdict.js';

const HEAD = 'a'.repeat(40);
/** The commit a spawned worker starts from in the store tests: a clean hand-off (T15055). */
const SPAWN_BASE = 'c'.repeat(40);
const cleanSpawn = (): SpawnHead => ({ headSha: SPAWN_BASE, baseSha: SPAWN_BASE, clean: true });
const NEXT = 'b'.repeat(40);

/** A diff that implements AC1 (a limit option) and not AC2 (an error on a negative limit). */
const DIFF = [
  'diff --git a/src/list.ts b/src/list.ts',
  '--- a/src/list.ts',
  '+++ b/src/list.ts',
  '@@ -1,3 +1,4 @@',
  ' export function list(items: string[], opts: { limit?: number } = {}) {',
  '-  return items;',
  '+  return opts.limit === undefined ? items : items.slice(0, opts.limit);',
  ' }',
  'diff --git a/.changeset/list-limit.md b/.changeset/list-limit.md',
  '--- /dev/null',
  '+++ b/.changeset/list-limit.md',
  '@@ -0,0 +1,2 @@',
  '+Closes: T001 AC1,AC2',
  '+Adds --limit and rejects a negative limit.',
  '',
].join('\n');

function stubGh(
  heads: string[],
  diff = DIFF,
  commits: string[] = [],
  commitsFrom: boolean | null = true,
): ReviewDeps {
  let i = 0;
  return {
    prHead: async () => heads[Math.min(i++, heads.length - 1)] ?? null,
    prDiff: async () => ({ diff, mergeBaseSha: 'e'.repeat(40) }),
    prCommitMessages: async () => commits,
    prCommitsFrom: async () => commitsFrom,
  };
}

let env: TestDbEnv;

beforeEach(async () => {
  // T14852: a reviewer with no agent identity is refused, so the tests run as an identified
  // reviewer unless a test sets its own CLEO_AGENT_ID (the Mac mini shell exports one; CI does not).
  vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
  env = await createTestDb();
  await seedTasks(env.accessor, [
    {
      id: 'T001',
      title: 'list --limit',
      type: 'task',
      // T14268: not in progress until an author starts it (a seeded `active` carries a lease).
      status: 'pending',
      priority: 'medium',
      createdAt: new Date().toISOString(),
    },
  ]);
  await env.accessor.transaction(async (tx) => {
    await tx.insertAcRows(
      [
        'list accepts a limit option and returns at most that many items',
        'a negative limit is rejected with E_VALIDATION',
      ].map((text, i) => ({
        id: randomUUID(),
        taskId: 'T001',
        ordinal: i + 1,
        text,
        kind: 'text' as const,
        sourceKey: `direct:${i + 1}`,
        targetTaskId: null,
        projection: 'legacy',
      })),
    );
  });
});

afterEach(async () => {
  await env.cleanup();
  vi.unstubAllEnvs();
});

describe('the review packet (T14122)', () => {
  it('carries the diff and the criteria only: no changeset, PR body or Closes: line', async () => {
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    expect(packet).toMatchObject({
      prNumber: 7,
      headSha: HEAD,
      taskId: 'T001',
      acs: [
        { alias: 'AC1', text: 'list accepts a limit option and returns at most that many items' },
        { alias: 'AC2', text: 'a negative limit is rejected with E_VALIDATION' },
      ],
      withheldPaths: ['.changeset/list-limit.md'],
    });
    expect(packet.diff).toContain('opts.limit');
    expect(JSON.stringify(packet)).not.toMatch(/Closes:|rejects a negative limit/);
    expect(packet.packetSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a head that moved while the diff was read', async () => {
    await expect(buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD, NEXT]))).rejects.toThrow(
      /moved from aaaaaaa to bbbbbbb/,
    );
  });

  it('a diff carrying terminal escapes builds a stable packet with no raw escape byte (T14328)', async () => {
    const escaped = DIFF.replace(
      '+  return opts.limit',
      '+  // \u001b[31mred\u001b[0m in a CI log fixture\n+  return opts.limit',
    );
    const first = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD], escaped));
    const again = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD], escaped));
    expect(first.diff).not.toContain('\u001b');
    expect(first.diff).toContain('\\x1b[31mred\\x1b[0m');
    expect(again.packetSha256).toBe(first.packetSha256);
  });

  it("gh is asked for the diff verbatim, and a gh failure reports gh's own error (T14328)", async () => {
    const calls: string[][] = [];
    const ok = ghReviewDeps(
      (args) => {
        calls.push(args);
        if (args[1] === 'diff') return DIFF;
        if (args[0] === 'api') return `${NEXT}\n`;
        return args.includes('headRefOid') ? `${HEAD}\n` : `${HEAD} ${NEXT} main\n`;
      },
      () => {
        throw new Error('git must not run');
      },
    );
    await buildReviewPacket(env.tempDir, 7, 'T001', ok);
    expect(calls.find((a) => a[1] === 'diff')).toEqual([
      'pr',
      'diff',
      '7',
      '--color',
      'never',
      '--allow-escape-sequences',
    ]);
    const failing = ghReviewDeps(() => {
      throw Object.assign(new Error('Command failed: gh pr view 7'), {
        stderr:
          'GraphQL: Could not resolve to a PullRequest with the number of 7. (repository.pullRequest)\n',
      });
    });
    await expect(buildReviewPacket(env.tempDir, 7, 'T001', failing)).rejects.toThrow(
      /gh pr view 7 failed: GraphQL: Could not resolve to a PullRequest/,
    );
  });

  it('two diffs differing only in index-line abbreviation length hash to the same packet (T14325)', async () => {
    const abbreviated = (len: number): string =>
      DIFF.replace(
        '--- a/src/list.ts',
        `index ${'1a2b3c4d5e6f'.slice(0, len)}..${'6f5e4d3c2b1a'.slice(0, len)} 100644\n--- a/src/list.ts`,
      );
    const ten = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD], abbreviated(10)));
    const nine = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD], abbreviated(9)));
    expect(nine.packetSha256).toBe(ten.packetSha256);
    expect(ten.diff).toContain('index 100644\n--- a/src/list.ts');
    expect(canonicalDiff('index 1a2b3c4..6f5e4d3\n')).toBe('index\n');
    // A real change still moves the packet.
    const changed = await buildReviewPacket(
      env.tempDir,
      7,
      'T001',
      stubGh([HEAD], abbreviated(10).replace('items.slice(0, opts.limit)', 'items')),
    );
    expect(changed.packetSha256).not.toBe(ten.packetSha256);
  });

  it('withholdDiffPaths keeps every other file whole', () => {
    const { diff, withheldPaths } = withholdDiffPaths(DIFF);
    expect(withheldPaths).toEqual(['.changeset/list-limit.md']);
    expect(diff.startsWith('diff --git a/src/list.ts')).toBe(true);
    expect(diff).not.toContain('.changeset');
  });
});

/** `docs.test.ts` before PR #3273 of this repository, which moved it and edited one line. */
const PR_3273_BEFORE = `/**
 * Tests for docs CLI command (native citty).
 * @task T4551 (sync/gap-check), T797 (add/list/fetch/remove)
 * @epic T4545 (legacy), T760 (attachments)
 */

import { describe, expect, it } from 'vitest';
import { docsCommand } from '../commands/docs.js';

describe('docsCommand (native citty)', () => {
  it('exports a command with the correct name', () => {
    expect(docsCommand).toBeDefined();
    const meta = typeof docsCommand.meta === 'function' ? docsCommand.meta() : docsCommand.meta;
    expect((meta as { name: string }).name).toBe('docs');
  });

  it('has a description containing "docs"', () => {
    const meta = typeof docsCommand.meta === 'function' ? docsCommand.meta() : docsCommand.meta;
    expect((meta as { description: string }).description).toContain('Canonical');
  });

  it('has sync and check subcommands', () => {
    // T13361: gap-check retired (replaced by docs check); sync retained until
    // the T9645 reingest workflow migrates off it.
    const subs = docsCommand.subCommands as Record<string, unknown> | undefined;
    expect(subs).toBeDefined();
    expect(subs?.['sync']).toBeDefined();
    expect(subs?.['check']).toBeDefined();
    expect(subs?.['gap-check']).toBeUndefined();
  });

  it('has add, list, fetch, remove subcommands', () => {
    const subs = docsCommand.subCommands as Record<string, unknown> | undefined;
    expect(subs?.['add']).toBeDefined();
    expect(subs?.['list']).toBeDefined();
    expect(subs?.['fetch']).toBeDefined();
    expect(subs?.['remove']).toBeDefined();
  });
});
`;

/** What `gh pr diff 3273` printed, verbatim. */
const PR_3273_GH_DIFF = `diff --git a/packages/cleo/src/cli/__tests__/docs.test.ts b/packages/cleo/src/cli/commands/__tests__/docs.test.ts
similarity index 96%
rename from packages/cleo/src/cli/__tests__/docs.test.ts
rename to packages/cleo/src/cli/commands/__tests__/docs.test.ts
index 2674c22d2f..fdd56b4b36 100644
--- a/packages/cleo/src/cli/__tests__/docs.test.ts
+++ b/packages/cleo/src/cli/commands/__tests__/docs.test.ts
@@ -5,7 +5,7 @@
  */
 
 import { describe, expect, it } from 'vitest';
-import { docsCommand } from '../commands/docs.js';
+import { docsCommand } from '../docs.js';
 
 describe('docsCommand (native citty)', () => {
   it('exports a command with the correct name', () => {
`;

describe('a PR diff GitHub refuses as too large (T15609)', () => {
  const OLD = 'packages/cleo/src/cli/__tests__/docs.test.ts';
  const NEW = 'packages/cleo/src/cli/commands/__tests__/docs.test.ts';
  const TOO_LARGE =
    'could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000) (https://api.github.com/repos/o/r/pulls/7)\nPullRequest.diff too_large\n';
  let root: string;
  let clone: string;
  let base: string;
  let head: string;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

  const put = (cwd: string, file: string, text: string): void => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };

  /**
   * gh for PR 7 at `headSha`; `diff` null answers the diff with GitHub's 406. GitHub's compare
   * answer is the merge base in the origin repository.
   */
  const ghAt = (headSha: string, diff: string | null = null): ReviewDeps =>
    ghReviewDeps((args) => {
      if (args[0] === 'api') {
        const range = /^repos\/\{owner\}\/\{repo\}\/compare\/(\w+)\.\.\.(\w+)$/.exec(args[1] ?? '');
        return git(path.join(root, 'origin.git'), 'merge-base', range?.[1] ?? '', range?.[2] ?? '');
      }
      if (args[1] === 'diff') {
        if (diff !== null) return diff;
        throw Object.assign(new Error('Command failed: gh pr diff 7'), { stderr: TOO_LARGE });
      }
      return args.includes('headRefOid') ? headSha : `${headSha} ${base} main`;
    });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'review-too-large-'));
    const origin = path.join(root, 'origin.git');
    const author = path.join(root, 'author');
    clone = path.join(root, 'clone');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, author);
    git(author, 'checkout', '-q', '-B', 'main');
    put(author, OLD, PR_3273_BEFORE);
    git(author, 'add', '-A');
    git(author, 'commit', '-q', '-m', 'base');
    git(author, 'push', '-q', 'origin', 'main');
    git(root, 'clone', '-q', origin, clone);
    git(author, 'checkout', '-q', '-b', 'pr');
    git(author, 'rm', '-q', OLD);
    put(author, NEW, PR_3273_BEFORE.replace('../commands/docs.js', '../docs.js'));
    git(author, 'add', '-A');
    git(author, 'commit', '-q', '-m', 'move');
    head = git(author, 'rev-parse', 'HEAD');
    git(author, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    // Main moves on after the branch point: a three-dot diff leaves this file out.
    git(author, 'checkout', '-q', 'main');
    put(author, 'later.ts', 'export const later = 1;\n');
    git(author, 'add', '-A');
    git(author, 'commit', '-q', '-m', 'main moves');
    git(author, 'push', '-q', 'origin', 'main');
    base = git(author, 'rev-parse', 'HEAD');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('fetches the PR and gives the packet gh gives, whatever the clone configures', async () => {
    for (const [key, value] of [
      ['diff.renames', 'false'],
      ['diff.context', '9'],
      ['diff.noprefix', 'true'],
      ['diff.orderFile', 'no-such-file'],
    ] as const)
      git(clone, 'config', key, value);
    expect(() => git(clone, 'cat-file', '-e', head)).toThrow();

    const local = await ghAt(head).prDiff(clone, 7);
    expect(local?.diff).toContain('index 2674c22');
    expect(canonicalDiff(local?.diff ?? '')).toBe(canonicalDiff(PR_3273_GH_DIFF));

    const packet = (gh: ReviewDeps) =>
      buildReviewPacket(env.tempDir, 7, 'T001', {
        ...gh,
        prDiff: (_cwd, n) => gh.prDiff(clone, n),
      });
    const fromGit = await packet(ghAt(head));
    const fromGh = await packet(ghAt(head, PR_3273_GH_DIFF));
    expect(fromGit.packetSha256).toBe(fromGh.packetSha256);
    // Main moving on keeps the merge base; a base with another merge base is another packet.
    const branchPoint = git(clone, 'rev-parse', `${head}^`);
    expect(local?.mergeBaseSha).toBe(branchPoint);
    expect((await ghAt(head, PR_3273_GH_DIFF).prDiff(clone, 7))?.mergeBaseSha).toBe(branchPoint);
    base = head;
    expect((await packet(ghAt(head, PR_3273_GH_DIFF))).packetSha256).not.toBe(fromGh.packetSha256);
  });

  it.each([
    ['.git/info/attributes', () => put(clone, '.git/info/attributes', '*.ts -diff\n')],
    ['an uncommitted .gitattributes', () => put(clone, '.gitattributes', '*.ts binary\n')],
    [
      'core.attributesFile',
      () => {
        put(root, 'attributes', '*.ts -diff\n');
        git(clone, 'config', 'core.attributesFile', path.join(root, 'attributes'));
      },
    ],
  ])('shows the text of a file %s would hide', async (_name, hide) => {
    hide();
    git(clone, 'fetch', '-q', 'origin', 'refs/pull/7/head');
    // The clone's own diff hides the change.
    expect(git(clone, 'diff', 'FETCH_HEAD^', 'FETCH_HEAD')).toMatch(/^Binary files .* differ$/m);
    const local = await ghAt(head).prDiff(clone, 7);
    expect(canonicalDiff(local?.diff ?? '')).toBe(canonicalDiff(PR_3273_GH_DIFF));
  });

  it('shows text over core.bigFileThreshold, names a real binary as gh does, and refuses a text file git will not show', async () => {
    const author = path.join(root, 'author');
    git(author, 'checkout', '-q', 'pr');
    put(author, 'a.bin', 'a\0b\n');
    put(author, 'empty.ts', '');
    put(author, 'added.ts', 'export const added = 1;\n');
    git(author, 'add', '-A');
    git(author, 'commit', '-q', '-m', 'binary');
    git(author, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head');
    const next = git(author, 'rev-parse', 'HEAD');
    git(clone, 'config', 'core.bigFileThreshold', '1');
    git(clone, 'fetch', '-q', 'origin', 'refs/pull/7/head');
    expect(git(clone, 'diff', 'FETCH_HEAD^', 'FETCH_HEAD', '--', 'added.ts')).toMatch(
      /^Binary files .* differ$/m,
    );
    const local = canonicalDiff((await ghAt(next).prDiff(clone, 7))?.diff ?? '');
    expect(local).toContain(
      'diff --git a/a.bin b/a.bin\nnew file mode 100644\nindex\nBinary files /dev/null and b/a.bin differ\n',
    );
    expect(local).toContain('@@ -0,0 +1 @@\n+export const added = 1;\n');
    expect(local).toContain('diff --git a/empty.ts b/empty.ts\nnew file mode 100644\nindex\n');

    const hiding = ghReviewDeps(
      (args) => {
        if (args[1] === 'view') return `${HEAD} ${NEXT} main`;
        throw Object.assign(new Error('Command failed: gh pr diff 7'), { stderr: TOO_LARGE });
      },
      (args) => {
        if (args[0] === 'ls-remote') return `${HEAD}\trefs/pull/7/head\n`;
        if (args[0] === 'merge-base') return NEXT;
        if (args[0] === 'cat-file') return 'export const a = 1;\n';
        return `diff --git a/a.ts b/a.ts\nindex ${HEAD}..${NEXT} 100644\nBinary files a/a.ts and b/a.ts differ\n`;
      },
    );
    await expect(hiding.prDiff(clone, 7)).rejects.toMatchObject({
      codeName: PR_DIFF_TOO_LARGE,
      message: expect.stringContaining('git hides the changed text of diff --git a/a.ts b/a.ts'),
    });
  });

  it('refuses when origin serves another head than gh reports', async () => {
    await expect(ghAt(NEXT).prDiff(clone, 7)).rejects.toMatchObject({
      code: ExitCode.CONTEXT_STALE,
      codeName: PR_DIFF_TOO_LARGE,
      message: expect.stringContaining(`refs/pull/7/head is ${head}, not the head gh reports`),
      fix: expect.stringMatching(/^The PR head moved; rerun/),
    });
  });

  it('names too_large as its own reason, without the auth hint, when git cannot help either', async () => {
    git(clone, 'remote', 'remove', 'origin');
    const err = await ghAt(head)
      .prDiff(clone, 7)
      .catch((e: CleoError) => e);
    expect(err).toMatchObject({ code: ExitCode.DEPENDENCY_ERROR, codeName: PR_DIFF_TOO_LARGE });
    expect((err as CleoError).fix).toMatch(/local git/);
    expect((err as CleoError).fix).not.toMatch(/gh auth status/);
  });

  it('needs no local commits for a diff gh serves: the merge base comes from GitHub', async () => {
    const outside = path.join(root, 'no-repository');
    mkdirSync(outside);
    const served = await ghAt(head, PR_3273_GH_DIFF).prDiff(outside, 7);
    expect(served).toEqual({
      diff: PR_3273_GH_DIFF,
      mergeBaseSha: git(path.join(root, 'origin.git'), 'rev-parse', `${head}^`),
    });
  });

  it('refuses a packet for which GitHub names no merge base', async () => {
    const deps = ghReviewDeps((args) => {
      if (args[1] === 'diff') return DIFF;
      return args[0] === 'api' ? 'null\n' : `${HEAD} ${NEXT} main`;
    });
    await expect(deps.prDiff(clone, 7)).rejects.toMatchObject({
      code: ExitCode.DEPENDENCY_ERROR,
      codeName: PR_MERGE_BASE_UNKNOWN,
    });
  });
});

describe('recording a verdict (T14122)', () => {
  const record = async (
    over: Partial<Parameters<typeof recordReviewVerdict>[1]> = {},
    heads = [HEAD],
  ): Promise<ReviewVerdict> => {
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    return recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC2',
        verdict: 'unmet',
        reason: 'The diff never checks for a negative limit.',
        packetSha256: packet.packetSha256,
        ...over,
      },
      { deps: stubGh(heads) },
    );
  };

  it('a verdict on a packet fetched seconds earlier is not stale when only the index abbreviation changed (T14325)', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const withIndex = (ids: string): string =>
      DIFF.replace('--- a/src/list.ts', `index ${ids} 100644\n--- a/src/list.ts`);
    const packet = await buildReviewPacket(
      env.tempDir,
      7,
      'T001',
      stubGh([HEAD], withIndex('1a2b3c4d5e..6f5e4d3c2b')),
    );
    const v = await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC2',
        verdict: 'unmet',
        reason: 'The diff never checks for a negative limit.',
        packetSha256: packet.packetSha256,
      },
      { deps: stubGh([HEAD], withIndex('1a2b3c4d5..6f5e4d3c2')) },
    );
    expect(v).toMatchObject({ headSha: HEAD, verdict: 'unmet' });
  });

  it('records an unmet verdict under the reviewer’s session, bound to the head, with the authors', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const v = await record();
    expect(v).toMatchObject({
      taskId: 'T001',
      ac: 'AC2',
      prNumber: 7,
      headSha: HEAD,
      verdict: 'unmet',
      reviewer: { sessionId: BOUND_TEST_SESSION_ID, agentId: 'agent-reviewer' },
    });
    expect(v.authors.sessionIds).toContain('ses_author');
    expect(v.authors.agentIds).toEqual(['agent-author']);
    // T14259: the verdict binds the criterion text it judged.
    expect(v.acTextSha256).toBe(acTextSha256('a negative limit is rejected with E_VALIDATION'));
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([v]);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 8)).toEqual([]);
  });

  describe('a test that changed after the merge (T15622)', () => {
    const met = { verdict: 'met' as const, reason: 'The newer test still covers it.' };
    const files = ['src/list.test.ts'];
    let base: string;
    const git = (...args: string[]): string =>
      execFileSync(
        'git',
        [
          ...['user.name=t', 'user.email=t@example.test', 'commit.gpgsign=false'],
          'core.hooksPath=/dev/null',
        ]
          .flatMap((setting) => ['-c', setting])
          .concat(args),
        { cwd: env.tempDir, encoding: 'utf-8' },
      ).trim();
    /** Commit `content` as the test file, with `trailer` in the message. */
    const change = (content: string, trailer = ''): string => {
      mkdirSync(path.join(env.tempDir, 'src'), { recursive: true });
      writeFileSync(path.join(env.tempDir, files[0]!), content);
      git('add', files[0]!);
      git('commit', '--quiet', '-m', `change the test\n\n${trailer}`);
      return git('rev-parse', 'HEAD');
    };
    /** Commit it on a branch and merge that, as a pull request lands. */
    const land = (content: string, trailer: string): { commit: string; branch: string } => {
      git('switch', '--quiet', '-c', 'side');
      const branch = change(content, trailer);
      git('switch', '--quiet', 'main');
      git('merge', '--quiet', '--no-ff', '-m', 'Merge side', 'side');
      git('branch', '-D', 'side');
      return { commit: git('rev-parse', 'HEAD'), branch };
    };
    const later = async (commit: string, from = base, names = files): Promise<ReviewVerdict> => {
      const deps: ReviewDeps = {
        ...stubGh([HEAD]),
        prDiff: async () => ({ diff: DIFF, mergeBaseSha: from }),
      };
      const { packetSha256 } = await buildReviewPacket(env.tempDir, 7, 'T001', deps);
      return recordReviewVerdict(
        env.tempDir,
        {
          ...met,
          prNumber: 7,
          taskId: 'T001',
          ac: 'AC2',
          packetSha256,
          laterTest: { commit, files: names },
        },
        { deps },
      );
    };
    const claim = () =>
      env.accessor.claimTask('T001', {
        sessionId: 'ses_author',
        agentId: 'agent-author',
        mode: 'acquire',
      });

    beforeEach(async () => {
      git('init', '--quiet', '-b', 'main');
      base = change('old');
      await bindTestSession(env);
    });

    it('refuses who changed it, also on a merged branch, and accepts a third agent', async () => {
      await claim();
      const { commit } = land('new', 'Cleo-Agent: agent-changer');
      vi.stubEnv('CLEO_AGENT_ID', 'agent-changer');
      await expect(later(commit)).rejects.toThrow(
        /agent agent-changer\) changed src\/list\.test\.ts/,
      );
      expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);

      vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
      const accepted = await later(commit.slice(0, 10));
      expect(accepted.laterTest).toEqual({ commit, files });
      expect(accepted.authors.agentIds).toEqual(['agent-author', 'agent-changer']);
      expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([accepted]);
    });

    it('names the commits that name no session or agent', async () => {
      await claim();
      const unnamed = change('by hand');
      const { commit } = land('new', 'Cleo-Session: ses_changer');
      const accepted = await later(commit);
      expect(accepted.laterTest?.commitsWithoutAuthor).toEqual([unnamed]);
      expect(accepted.authors.sessionIds).toEqual(['ses_author', 'ses_changer']);
    });

    it('counts who made the same change on another branch, not who only merged main', async () => {
      await claim();
      git('switch', '--quiet', '-c', 'side');
      change('new', 'Cleo-Agent: agent-same');
      git('switch', '--quiet', 'main');
      change('new', 'Cleo-Agent: agent-changer');
      git('merge', '--quiet', '--no-ff', '-m', 'Merge side', 'side');
      git('switch', '--quiet', '-c', 'late', base);
      git('commit', '--quiet', '--allow-empty', '-m', 'other work');
      git('merge', '--quiet', '--no-ff', '-m', 'Merge main\n\nCleo-Agent: agent-merger', 'main');
      git('switch', '--quiet', 'main');
      git('merge', '--quiet', '--no-ff', '-m', 'Merge late', 'late');
      const accepted = await later(git('rev-parse', 'HEAD'));
      expect([...accepted.authors.agentIds].sort()).toEqual([
        'agent-author',
        'agent-changer',
        'agent-same',
      ]);
      expect(accepted.laterTest?.commitsWithoutAuthor).toBeUndefined();
    });

    it('does not take who changed it for the proven author of the task', async () => {
      const { commit } = land('new', 'Cleo-Agent: agent-changer');
      await expect(later(commit)).rejects.toMatchObject({ codeName: 'E_AUTHOR_UNPROVEN' });
    });

    it('refuses when git cannot read the changes, the commit or the file', async () => {
      await claim();
      const { commit, branch } = land('new', 'Cleo-Agent: agent-changer');
      await expect(later(commit, 'e'.repeat(40))).rejects.toThrow(/could not be read/);
      await expect(later(branch)).rejects.toThrow(/is not a commit of main/);
      await expect(later('d'.repeat(40))).rejects.toThrow(/does not have src\/list\.test\.ts/);
      await expect(later(commit, base, ['src/other.test.ts'])).rejects.toThrow(/does not have/);
      await expect(later(commit, base, [])).rejects.toThrow(/names no test file/);
      expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
    });
  });

  it('fences new and repeated verdicts to the remote claim generation', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_remote',
      agentId: 'agent-remote',
      mode: 'acquire',
    });
    await bindTestSession(env);
    const first = await record({ expectedEpoch: 1 });
    expect(first.verdict).toBe('unmet');
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_other',
      agentId: 'agent-other',
      mode: 'force',
      expectedEpoch: 1,
    });
    await expect(record({ expectedEpoch: 1 })).rejects.toMatchObject({ code: 35 });
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([first]);
    expect(await record({ expectedEpoch: 2 })).toEqual(first);
  });

  it('T14865: recording the same verdict twice returns the first verdict and adds no row', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const first = await record();
    const again = await record({ reason: 'Said again after a retry.' });
    expect(again.id).toBe(first.id);
    expect(again.reason).toBe(first.reason);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([first]);
  });

  it('T14865: a different outcome or head still records a new verdict that supersedes', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const unmet = await record();
    const met = await record({ verdict: 'met', reason: 'The negative-limit check is in list().' });
    expect(met.id).not.toBe(unmet.id);
    // Flipping back to unmet after the met is a new verdict, not a repeat of the first one.
    const unmetAgain = await record();
    expect(unmetAgain.id).not.toBe(unmet.id);
    expect((await reviewVerdictsFor(env.tempDir, 'T001', 7)).map((v) => v.id)).toEqual([
      unmet.id,
      met.id,
      unmetAgain.id,
    ]);
    // A new head is a new packet and a new verdict.
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([NEXT]));
    const onNext = await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC2',
        verdict: 'unmet',
        reason: 'The diff never checks for a negative limit.',
        packetSha256: packet.packetSha256,
      },
      { deps: stubGh([NEXT]) },
    );
    expect(onNext.headSha).toBe(NEXT);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toHaveLength(4);
  });

  it('T14865: the same outcome from another reviewer session is its own verdict', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const mine = await record();
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer-two');
    const theirs = await record();
    expect(theirs.id).not.toBe(mine.id);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toHaveLength(2);
  });

  it('refuses the author as reviewer, by session or by agent id', async () => {
    await bindTestSession(env);
    await env.accessor.claimTask('T001', {
      sessionId: BOUND_TEST_SESSION_ID,
      agentId: null,
      mode: 'acquire',
    });
    await expect(record()).rejects.toThrow(/is an author of T001/);
    await env.accessor.unclaimTask('T001', { sessionId: BOUND_TEST_SESSION_ID });
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-x',
      mode: 'acquire',
    });
    vi.stubEnv('CLEO_AGENT_ID', 'agent-x');
    await expect(record()).rejects.toThrow(/agent agent-x\) is an author of T001/);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
  });

  it('refuses a task with no recorded author, and an unbound reviewer', async () => {
    await bindTestSession(env);
    await expect(record()).rejects.toThrow(/has no recorded author/);
    vi.stubEnv('CLEO_SESSION_ID', '');
    // An inherited provider id can mint a session for the named reviewer.
    for (const source of TERMINAL_KEY_SOURCES) {
      if (source.kind === 'provider') vi.stubEnv(source.envVar, undefined);
    }
    await expect(record()).rejects.toThrow(/reviewer’s own CLEO session/);
  });

  describe('authors are claimants and commit trailers; the filer only as a last resort (T14718, T14850)', () => {
    /** File a task through `cleo add` under `session` and `agent`. */
    const file = async (session: string, agent: string): Promise<string> => {
      await bindTestSession(env, session);
      vi.stubEnv('CLEO_AGENT_ID', agent);
      const { task } = await addTask(
        {
          title: `Filed by ${agent}`,
          description: `A task ${agent} files for someone else to deliver`,
          acceptance: ['the fix ships'],
          skipContainmentInvariant: true,
        },
        env.tempDir,
        env.accessor,
      );
      // The filer is kept as provenance, and on the creation audit row.
      expect(task.provenance).toEqual({ createdBy: agent, modifiedBy: null, sessionId: session });
      const created = await env.accessor.queryAuditLog({
        taskIds: [task.id],
        actions: ['task_created'],
      });
      expect(created.map((r) => r.sessionId)).toEqual([session]);
      return task.id;
    };
    /** Record a verdict on AC1 as `session`/`agent`, the PR's commits carrying `commits`. */
    const verdictAs = async (
      taskId: string,
      session: string,
      agent: string,
      commits: string[] = [],
    ): Promise<ReviewVerdict> => {
      await bindTestSession(env, session);
      vi.stubEnv('CLEO_AGENT_ID', agent);
      const deps = stubGh([HEAD], DIFF, commits);
      const packet = await buildReviewPacket(env.tempDir, 7, taskId, deps);
      return recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId,
          ac: 'AC1',
          verdict: 'met',
          reason: 'The diff ships the fix.',
          packetSha256: packet.packetSha256,
        },
        { deps },
      );
    };
    const workerCommit = 'fix: T9 the fix\n\nCleo-Session: ses_worker\nCleo-Agent: agent-worker';

    it('(i) the lead files, a worker claims and implements, the lead records the verdict: allowed', async () => {
      const id = await file('ses_lead', 'lead');
      await env.accessor.claimTask(id, {
        sessionId: 'ses_worker',
        agentId: 'agent-worker',
        mode: 'acquire',
      });
      const v = await verdictAs(id, 'ses_lead', 'lead', [workerCommit]);
      expect(v.reviewer).toEqual({ sessionId: 'ses_lead', agentId: 'lead' });
      expect(v.authors).toEqual({ sessionIds: ['ses_worker'], agentIds: ['agent-worker'] });
    });

    it('(ii) a coordinator files, an unclaimed worker implements and pushes: the worker is the author and its own verdict is refused', async () => {
      const id = await file('ses_coordinator', 'coordinator');
      await expect(verdictAs(id, 'ses_worker', 'agent-worker', [workerCommit])).rejects.toThrow(
        /is an author of/,
      );
      // From another session, the worker's agent id still names it.
      await expect(verdictAs(id, 'ses_other', 'agent-worker', [workerCommit])).rejects.toThrow(
        /agent agent-worker\) is an author of/,
      );
      const v = await verdictAs(id, 'ses_reviewer', 'agent-reviewer', [workerCommit]);
      expect(v.authors).toEqual({ sessionIds: ['ses_worker'], agentIds: ['agent-worker'] });
      expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([v]);
    });

    it('(iii) the implementer verdicts its own claimed task: refused', async () => {
      const id = await file('ses_lead', 'lead');
      await env.accessor.claimTask(id, {
        sessionId: 'ses_worker',
        agentId: 'agent-worker',
        mode: 'acquire',
      });
      await expect(verdictAs(id, 'ses_worker', 'agent-worker')).rejects.toThrow(/is an author of/);
      expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
    });

    const claimHint = (id: string) => 'CLEO_SESSION_ID=<author session id> cleo claim ' + id;

    it('T14850: a task filed in one session and reviewed from another agent’s session has only a presumed filer, so the verdict is refused until the deliverer claims (B4)', async () => {
      const id = await file('ses_filer', 'cleo-dev');
      const refused = await verdictAs(id, 'ses_reviewer', 'agent-reviewer').catch(
        (e: unknown) => e,
      );
      expect(String(refused)).toMatch(/has no proven author/);
      expect(refused).toMatchObject({ fix: expect.stringContaining(claimHint(id)) });
      // A filer is not a proven author, by either session or agent.
      for (const [session, agent] of [
        ['ses_filer', 'other'],
        ['ses_elsewhere', 'cleo-dev'],
      ] as const) {
        await expect(verdictAs(id, session, agent)).rejects.toMatchObject({
          codeName: 'E_AUTHOR_UNPROVEN',
          message: expect.stringContaining('has no proven author'),
          fix: expect.stringContaining(claimHint(id)),
        });
      }
      expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
      // Once the delivering session claims, the author is proven and another agent records.
      await env.accessor.claimTask(id, {
        sessionId: 'ses_worker',
        agentId: 'agent-worker',
        mode: 'acquire',
      });
      const v = await verdictAs(id, 'ses_filer', 'cleo-dev');
      expect(v.reviewer).toEqual({ sessionId: 'ses_filer', agentId: 'cleo-dev' });
      expect(v.authors).toEqual({ sessionIds: ['ses_worker'], agentIds: ['agent-worker'] });
    });

    it('T14850 B4: a worker who delivered without a claim or trailers cannot review a task someone else filed', async () => {
      const id = await file('ses_coordinator', 'coordinator');
      const refused = await verdictAs(id, 'ses_worker', 'agent-worker').catch((e: unknown) => e);
      expect(String(refused)).toMatch(/has no proven author/);
      expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
    });

    it('T14850 B2/B3: a placeholder assignee neither drops the filer nor lets anyone through', async () => {
      const id = await file('ses_filer', 'cleo-dev');
      await env.accessor.updateTaskFields(id, { assignee: 'placeholder' });
      // B3: the filer stays presumed next to the assignee, so the filer is refused.
      await expect(verdictAs(id, 'ses_filer', 'other')).rejects.toThrow(/has no proven author/);
      await expect(verdictAs(id, 'ses_elsewhere', 'cleo-dev')).rejects.toThrow(
        /has no proven author/,
      );
      await expect(verdictAs(id, 'ses_elsewhere2', 'placeholder')).rejects.toThrow(
        /has no proven author/,
      );
      // B2: and a third agent is refused too, because the author is not proven.
      const refused = await verdictAs(id, 'ses_reviewer', 'agent-reviewer').catch(
        (e: unknown) => e,
      );
      expect(String(refused)).toMatch(/has no proven author/);
      expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
      // A trailer names the real author: the assignee and filer drop out and nothing is presumed.
      const proven = await verdictAs(id, 'ses_filer', 'cleo-dev', [workerCommit]);
      expect(proven.authors).toEqual({ sessionIds: ['ses_worker'], agentIds: ['agent-worker'] });
    });

    it('T14850 B1: the assignee cannot review from a fresh session with CLEO_AGENT_ID unset, because the session handle names it', async () => {
      const id = await file('ses_filer', 'cleo-dev');
      await env.accessor.updateTaskFields(id, { assignee: 'agent-assignee' });
      await bindTestSession(env, 'ses_fresh');
      await env.accessor.upsertSingleSession({
        id: 'ses_fresh',
        name: 'fresh',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        lastActivity: new Date().toISOString(),
        agentHandle: 'agent-assignee',
      });
      vi.stubEnv('CLEO_AGENT_ID', '');
      const deps = stubGh([HEAD], DIFF, []);
      const packet = await buildReviewPacket(env.tempDir, 7, id, deps);
      await expect(
        recordReviewVerdict(
          env.tempDir,
          {
            prNumber: 7,
            taskId: id,
            ac: 'AC1',
            verdict: 'met',
            reason: 'ok',
            packetSha256: packet.packetSha256,
          },
          { deps },
        ),
      ).rejects.toThrow(/has no proven author/);
    });

    it('T14850 B5: spelling and @host do not hide a self-review', async () => {
      const id = await file('ses_lead', 'lead');
      await env.accessor.claimTask(id, {
        sessionId: 'ses_worker',
        agentId: 'cleo-dev',
        mode: 'acquire',
      });
      for (const spelling of ['CleoDev', 'cleo-dev@mac-mini', 'CLEO_DEV', 'cleo.dev']) {
        await expect(verdictAs(id, 'ses_other_' + spelling.length, spelling)).rejects.toThrow(
          /is an author of/,
        );
      }
      const v = await verdictAs(id, 'ses_reviewer', 'agent-reviewer');
      expect(v.authors.agentIds).toEqual(['cleo-dev']);
    });

    it('T14850: a legacy task with no provenance presumes the session on its task_created audit row, and is refused until claimed', async () => {
      await env.accessor.appendLog({
        id: 'log-legacy-created',
        timestamp: new Date().toISOString(),
        action: 'task_created',
        taskId: 'T001',
        actor: 'system',
        sessionId: 'ses_legacy_filer',
        details: { title: 'legacy' },
      });
      const refused = await verdictAs('T001', 'ses_reviewer', 'agent-reviewer').catch(
        (e: unknown) => e,
      );
      expect(String(refused)).toMatch(/has no proven author/);
      await expect(verdictAs('T001', 'ses_legacy_filer', 'x')).rejects.toMatchObject({
        codeName: 'E_AUTHOR_UNPROVEN',
      });
      expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
    });
    it('T14850: a legacy task with no claim, trailer, assignee or filer is refused, and the fix names the exact commands', async () => {
      // T001 is seeded with no provenance, no claim and no creation audit row.
      const refused = await verdictAs('T001', 'ses_reviewer', 'agent-reviewer').catch(
        (err: unknown) => err,
      );
      expect(String(refused)).toMatch(/has no recorded author/);
      expect(refused).toMatchObject({
        fix: expect.stringContaining('CLEO_SESSION_ID=<author session id> cleo claim T001'),
      });
      expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
    });

    it('T14850: cleo add records the bound session’s agent handle when CLEO_AGENT_ID is unset', async () => {
      await bindTestSession(env, 'ses_handle');
      await env.accessor.upsertSingleSession({
        id: 'ses_handle',
        name: 'bound-test-session',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        lastActivity: new Date().toISOString(),
        agentHandle: 'handle-from-session',
      });
      vi.stubEnv('CLEO_AGENT_ID', '');
      const { task } = await addTask(
        {
          title: 'Filed with no CLEO_AGENT_ID',
          description: 'The filer agent comes from the session handle',
          acceptance: ['the fix ships'],
          skipContainmentInvariant: true,
        },
        env.tempDir,
        env.accessor,
      );
      expect(task.provenance).toEqual({
        createdBy: 'handle-from-session',
        modifiedBy: null,
        sessionId: 'ses_handle',
      });
    });

    it('T14850: the recorded verdict names the reviewer agent from its bound session handle when CLEO_AGENT_ID is unset', async () => {
      const id = await file('ses_lead', 'lead');
      await env.accessor.claimTask(id, {
        sessionId: 'ses_worker',
        agentId: 'agent-worker',
        mode: 'acquire',
      });
      await bindTestSession(env, 'ses_rev_handle');
      await env.accessor.upsertSingleSession({
        id: 'ses_rev_handle',
        name: 'reviewer',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        lastActivity: new Date().toISOString(),
        agentHandle: 'agentmbx-dev',
      });
      vi.stubEnv('CLEO_AGENT_ID', '');
      const deps = stubGh([HEAD], DIFF, []);
      const packet = await buildReviewPacket(env.tempDir, 7, id, deps);
      const v = await recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: id,
          ac: 'AC1',
          verdict: 'met',
          reason: 'ok',
          packetSha256: packet.packetSha256,
        },
        { deps },
      );
      expect(v.reviewer).toEqual({ sessionId: 'ses_rev_handle', agentId: 'agentmbx-dev' });
      expect((await reviewVerdictsFor(env.tempDir, id, 7))[0]?.reviewer.agentId).toBe(
        'agentmbx-dev',
      );
    });
    it('a PR whose commits cannot be read is refused', async () => {
      const id = await file('ses_lead', 'lead');
      await env.accessor.claimTask(id, { sessionId: 'ses_worker', agentId: null, mode: 'acquire' });
      await bindTestSession(env, 'ses_reviewer');
      const deps: ReviewDeps = { ...stubGh([HEAD]), prCommitMessages: async () => null };
      const packet = await buildReviewPacket(env.tempDir, 7, id, deps);
      await expect(
        recordReviewVerdict(
          env.tempDir,
          {
            prNumber: 7,
            taskId: id,
            ac: 'AC1',
            verdict: 'met',
            reason: 'ok',
            packetSha256: packet.packetSha256,
          },
          { deps },
        ),
      ).rejects.toThrow(/commits of PR #7 could not be read/);
    });
  });

  it('the no-author fix runs as written: the delivering session claims a BLOCKED task, then the reviewer records (T14300)', async () => {
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    await env.accessor.updateTaskFields('T001', { status: 'blocked' });
    const refused = await record().catch((err: unknown) => err);
    expect(refused).toMatchObject({ fix: expect.stringContaining('`cleo claim T001`') });
    expect(String((refused as { fix?: string }).fix)).toMatch(/never the reviewer/);
    // `cleo claim T001` from the delivering session (tasks.claim → claimTask).
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    const v = await record();
    expect(v.authors.sessionIds).toContain('ses_author');
    expect(v.reviewer.sessionId).toBe(BOUND_TEST_SESSION_ID);
  });

  it('a claim released by a refocus still names its author: the author is refused, another reviewer accepted (T14213)', async () => {
    // Session A (the bound test session) claims T001, then refocuses onto
    // other work, which releases the claim.
    await bindTestSession(env);
    await env.accessor.claimTask('T001', {
      sessionId: BOUND_TEST_SESSION_ID,
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await env.accessor.unclaimTask('T001', { sessionId: BOUND_TEST_SESSION_ID });
    expect((await env.accessor.loadSingleTask('T001'))?.claim ?? null).toBeNull();
    await expect(record()).rejects.toThrow(/is an author of T001/);

    // Session B, another agent, records the verdict.
    await bindTestSession(env, 'ses_20261103000000_b1b1b1');
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const v = await record();
    expect(v.reviewer.sessionId).toBe('ses_20261103000000_b1b1b1');
    expect(v.authors.sessionIds).toContain(BOUND_TEST_SESSION_ID);
    expect(v.authors.agentIds).toEqual(['agent-author']);
  });

  it('T15055: a lead take-over of an expired claim made to dispatch a worker does not make the lead an author', async () => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: past,
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead00');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
    });
    await env.accessor.unclaimTask('T001', { sessionId: lead });
    // The spawn (orchestrate spawn) hands the task to the worker's own session.
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      cleanSpawn,
    );
    const markers = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: [TASK_CLAIM_DISPATCH_ACTION],
    });
    expect(markers.map((m) => m.sessionId)).toEqual([lead]);

    const v = await record();
    expect(v.reviewer.sessionId).toBe(lead);
    expect(v.authors).toEqual({
      sessionIds: ['ses_old', 'ses_worker'],
      agentIds: ['agent-w', 'lane-s'],
    });
    // The worker still cannot review its own work.
    await bindTestSession(env, 'ses_worker');
    vi.stubEnv('CLEO_AGENT_ID', 'agent-w');
    await expect(record()).rejects.toThrow(/is an author of T001/);
    // A lead commit on the PR makes the lead an author again.
    await bindTestSession(env, lead);
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    await expect(
      recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: 'T001',
          ac: 'AC1',
          verdict: 'met',
          reason: 'limit applied',
          packetSha256: packet.packetSha256,
        },
        { deps: stubGh([HEAD], DIFF, [`fix: T001\n\nCleo-Session: ${lead}`]) },
      ),
    ).rejects.toThrow(/is an author of T001/);
  });

  it('T15055: the realistic path: the lead takes over and still holds the lease, and the spawn hands it off', async () => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: past,
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead02');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
    });
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'renew',
    });
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      cleanSpawn,
    );
    expect(
      (await env.accessor.queryAuditLog({ taskIds: ['T001'], actions: ['task_claim_handoff'] }))
        .length,
    ).toBe(1);
    const v = await record();
    expect(v.authors.sessionIds).toEqual(['ses_old', 'ses_worker']);
  });

  it('T15055 re-review: the marker clears the lead only from a clean recorded head that every PR commit descends from', async () => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: past,
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead05');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
    });
    // The lead committed on the task branch while it held the task: the head is not clean.
    const dirty = 'd'.repeat(40);
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      () => ({
        headSha: dirty,
        baseSha: SPAWN_BASE,
        clean: false,
      }),
    );
    const [marker] = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: [TASK_CLAIM_DISPATCH_ACTION],
    });
    expect(JSON.parse(marker?.detailsJson ?? '{}')).toMatchObject({
      headSha: dirty,
      baseSha: SPAWN_BASE,
      clean: false,
    });
    const verdictWith = async (commitsFrom: boolean | null): Promise<ReviewVerdict> => {
      const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
      return recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: 'T001',
          ac: 'AC1',
          verdict: 'met',
          reason: 'limit applied',
          packetSha256: packet.packetSha256,
        },
        { deps: stubGh([HEAD], DIFF, [], commitsFrom) },
      );
    };
    await expect(verdictWith(true)).rejects.toThrow(/is an author of T001/);
  });

  it('T15055 re-review: from a clean head, a PR commit not descended from it keeps the lead an author', async () => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: past,
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead06');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
    });
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      cleanSpawn,
    );
    const seen: string[] = [];
    const verdictWith = async (commitsFrom: boolean | null): Promise<ReviewVerdict> => {
      const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
      const deps = stubGh([HEAD], DIFF, [], commitsFrom);
      return recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: 'T001',
          ac: 'AC1',
          verdict: 'met',
          reason: 'limit applied',
          packetSha256: packet.packetSha256,
        },
        {
          deps: {
            ...deps,
            prCommitsFrom: async (cwd, pr, from) => {
              seen.push(from);
              return deps.prCommitsFrom?.(cwd, pr, from) ?? null;
            },
          },
        },
      );
    };
    await expect(verdictWith(false)).rejects.toThrow(/is an author of T001/);
    await expect(verdictWith(null)).rejects.toThrow(/is an author of T001/);
    const v = await verdictWith(true);
    expect(v.authors.sessionIds).toEqual(['ses_old', 'ses_worker']);
    expect(new Set(seen)).toEqual(new Set([SPAWN_BASE]));
  });

  it('T15055: a lead that took over, held the task (renewing its lease) and spawned later stays an author', async () => {
    const t = (min: number): string => new Date(Date.now() - min * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: t(120),
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead03');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
      now: t(25),
    });
    // Renewals write no audit row; the window runs from the take-over row regardless.
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'renew',
      now: t(1),
    });
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      cleanSpawn,
    );
    expect(
      await env.accessor.queryAuditLog({
        taskIds: ['T001'],
        actions: [TASK_CLAIM_DISPATCH_ACTION],
      }),
    ).toEqual([]);
    await expect(record()).rejects.toThrow(/is an author of T001/);
  });

  it('T15055: a lead that wrote to the task between its take-over and the spawn stays an author', async () => {
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_old',
      agentId: 'lane-s',
      mode: 'acquire',
      now: past,
    });
    const lead = await bindTestSession(env, 'ses_20261217000000_1ead04');
    vi.stubEnv('CLEO_AGENT_ID', 'cleocode-lead');
    await env.accessor.claimTask('T001', {
      sessionId: lead,
      agentId: 'cleocode-lead',
      mode: 'take-over',
    });
    await env.accessor.appendLog({
      action: 'task_updated',
      taskId: 'T001',
      actor: 'cleocode-lead',
      sessionId: lead,
      details: { field: 'notes' },
    });
    await claimSpawnedTask(
      env.tempDir,
      'T001',
      { sessionId: 'ses_worker', agentId: 'agent-w' },
      cleanSpawn,
    );
    await expect(record()).rejects.toThrow(/is an author of T001/);
  });

  it('refuses a stale packet: the head moved since the reviewer read it', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
    await expect(record({}, [NEXT])).rejects.toThrow(
      /changed since it was reviewed \(now head bbbbbbb\)/,
    );
  });

  it('refuses an unknown criterion and an empty reason', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
    await expect(record({ ac: 'AC9' })).rejects.toThrow(/has no criterion AC9 \(it has AC1, AC2\)/);
    await expect(record({ reason: '  ' })).rejects.toThrow(/needs a --reason/);
  });
});

describe('review identity hardening (T14852)', () => {
  const handleSession = async (id: string, handle: string | null): Promise<void> => {
    await bindTestSession(env, id);
    await env.accessor.upsertSingleSession({
      id,
      name: 'identity-test-session',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      ...(handle === null ? {} : { agentHandle: handle }),
    });
  };
  /** A task claimed (and so authored) by agent-worker in ses_worker. */
  const claimed = async (): Promise<string> => {
    await bindTestSession(env, 'ses_lead');
    vi.stubEnv('CLEO_AGENT_ID', 'lead');
    const { task } = await addTask(
      {
        title: 'Claimed by agent-worker',
        description: 'A task a worker claims and delivers',
        acceptance: ['the fix ships'],
        skipContainmentInvariant: true,
      },
      env.tempDir,
      env.accessor,
    );
    await env.accessor.claimTask(task.id, {
      sessionId: 'ses_worker',
      agentId: 'agent-worker',
      mode: 'acquire',
    });
    return task.id;
  };
  const record = async (taskId: string, reason = 'The diff ships the fix.') => {
    const deps = stubGh([HEAD], DIFF, []);
    const packet = await buildReviewPacket(env.tempDir, 7, taskId, deps);
    return recordReviewVerdict(
      env.tempDir,
      { prNumber: 7, taskId, ac: 'AC1', verdict: 'met', reason, packetSha256: packet.packetSha256 },
      { deps },
    );
  };
  /** Verdict from a session whose handle is known (or absent), with CLEO_AGENT_ID set to agent. */
  const verdictFrom = async (
    taskId: string,
    session: string,
    handle: string | null,
    agent: string | null,
  ) => {
    await handleSession(session, handle);
    vi.stubEnv('CLEO_AGENT_ID', agent ?? '');
    return record(taskId);
  };

  it('AC1: a claimed author cannot review by setting CLEO_AGENT_ID to another name', async () => {
    const id = await claimed();
    await expect(
      verdictFrom(id, 'ses_author', 'agent-worker', 'someone-else'),
    ).rejects.toMatchObject({
      code: ExitCode.SESSION_UNBOUND,
      fix: expect.stringContaining('cleo session start'),
    });
    expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
  });

  it('AC1: the same agent spelled differently in CLEO_AGENT_ID and the handle is not a disagreement', async () => {
    const id = await claimed();
    const v = await verdictFrom(id, 'ses_rev', 'Reviewer-One', 'reviewer_one@mac-mini');
    expect(v.reviewer).toEqual({ sessionId: 'ses_rev', agentId: 'Reviewer-One' });
  });

  it('AC1: a session with no handle falls back to CLEO_AGENT_ID, and the author is still refused', async () => {
    const id = await claimed();
    await expect(verdictFrom(id, 'ses_nohandle', null, 'agent-worker')).rejects.toThrow(
      /is an author of/,
    );
  });

  it('AC2: a reviewer with no session handle and no CLEO_AGENT_ID is refused', async () => {
    const id = await claimed();
    await expect(verdictFrom(id, 'ses_anon', null, null)).rejects.toThrow(/has no identity/);
    expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
  });

  it('AC2: with CLEO_AGENT_ID unset, the verdict records the bound session handle', async () => {
    const id = await claimed();
    const v = await verdictFrom(id, 'ses_mbx', 'agentmbx-dev', null);
    expect(v.reviewer).toEqual({ sessionId: 'ses_mbx', agentId: 'agentmbx-dev' });
  });

  it('AC3: identityKey folds NFKC, full-width letters and Cyrillic and Greek look-alikes', () => {
    expect(identityKey('cleo-dev')).toBe('cleodev');
    expect(identityKey('\uFF43\uFF4C\uFF45\uFF4F-\uFF44\uFF45\uFF56')).toBe('cleodev');
    expect(identityKey('\u0441leo-dev')).toBe('cleodev');
    expect(identityKey('cleo-d\u0435v')).toBe('cleodev');
    expect(identityKey('\u03BFrca')).toBe('orca');
    expect(identityKey('agen\u03C4')).toBe('agent');
    expect(identityKey('Cleo Dev@mac-mini')).toBe('cleodev');
  });

  it('AC3: an author reviewing under a look-alike spelling of its name is refused', async () => {
    const id = await claimed();
    await expect(verdictFrom(id, 'ses_lookalike', null, '\u0430gent-worker')).rejects.toThrow(
      /is an author of/,
    );
    await expect(verdictFrom(id, 'ses_fullwidth', null, '\uFF41gent-worker')).rejects.toThrow(
      /is an author of/,
    );
  });
  it('T14859: an author reviewing under an accented, decomposed or zero-width spelling of its name is refused', async () => {
    const id = await claimed();
    for (const [session, agent] of [
      ['ses_accent', 'ag\u00E9nt-worker'],
      ['ses_decomposed', 'age\u0301nt-worker'],
      ['ses_zwsp', 'agent\u200B-worker'],
      ['ses_bom', '\uFEFFagent-worker'],
      ['ses_spaces', '  agent - worker  '],
    ] as const) {
      await expect(verdictFrom(id, session, null, agent)).rejects.toThrow(/is an author of/);
    }
    expect(await reviewVerdictsFor(env.tempDir, id, 7)).toEqual([]);
  });
});

describe('reviewAuthors (T14122)', () => {
  it('collects the claim holder, replaced holders and the commit trailers, never the filer (T14718)', () => {
    // The filer's provenance rides along and must not count.
    const task: Pick<Task, 'claim' | 'provenance'> = {
      claim: {
        sessionId: 'ses_now',
        agentId: 'agent-now',
        claimedAt: '',
        leaseExpiresAt: '',
      },
      provenance: { createdBy: 'lead', modifiedBy: null, sessionId: 'ses_created' },
    };
    const authors = reviewAuthors(
      task,
      [
        {
          sessionId: 'ses_now',
          beforeJson: JSON.stringify({ sessionId: 'ses_before', agentId: 'agent-before' }),
          afterJson: null,
        },
      ],
      [
        'fix: T1 a\n\nbody\n\nCleo-Session: ses_commit\ncleo-agent: agent-commit',
        'fix: T1 b\n\nmentions Cleo-Session: ses_prose inline',
      ],
    );
    expect(authors).toEqual({
      sessionIds: ['ses_before', 'ses_commit', 'ses_now'],
      agentIds: ['agent-before', 'agent-commit', 'agent-now'],
    });
  });

  it('T14850: presumes the union of the assignee and the filer, only when asked and only when nothing else names an author', () => {
    const filed: Pick<Task, 'claim' | 'provenance' | 'assignee'> = {
      claim: null,
      provenance: { createdBy: 'cleo-dev', modifiedBy: null, sessionId: 'ses_filer' },
    };
    // Strict by default: dispatch and request routing never presume.
    expect(reviewAuthors(filed, [], [])).toEqual({ sessionIds: [], agentIds: [] });
    expect(reviewAuthors(filed, [], [], {})).toEqual({
      sessionIds: ['ses_filer'],
      agentIds: ['cleo-dev'],
      fallback: 'filer',
    });
    // B3: the union of assignee and filer, never the assignee instead of the filer.
    expect(reviewAuthors({ ...filed, assignee: 'agent-a' }, [], [], {})).toEqual({
      sessionIds: ['ses_filer'],
      agentIds: ['agent-a', 'cleo-dev'],
      fallback: 'assignee',
    });
    // A creation audit row names the filer of a task whose provenance was never stored.
    expect(
      reviewAuthors({ claim: null }, [], [], { createdRows: [{ sessionId: 'ses_row' }] }),
    ).toEqual({ sessionIds: ['ses_row'], agentIds: [], fallback: 'filer' });
    // A trailer is a proven author: nothing is presumed.
    expect(reviewAuthors(filed, [], ['fix: T1\n\nCleo-Agent: agent-w'], {})).toEqual({
      sessionIds: [],
      agentIds: ['agent-w'],
    });
    expect(reviewAuthors({ claim: null }, [], [], {})).toEqual({ sessionIds: [], agentIds: [] });
  });
});

describe('reviewAuthors and the dispatch marker (T15055)', () => {
  const at = (m: number): string => new Date(Date.UTC(2026, 11, 17, 6, m)).toISOString();
  const takeover = {
    action: 'task_claim_takeover',
    sessionId: 'ses_lead',
    timestamp: at(1),
    detailsJson: JSON.stringify({ mode: 'take-over', leaseExpired: true }),
    beforeJson: JSON.stringify({ sessionId: 'ses_old', agentId: 'lane-s' }),
    afterJson: JSON.stringify({ sessionId: 'ses_lead', agentId: 'lead' }),
  };
  const release = {
    action: 'task_claim_released',
    sessionId: 'ses_lead',
    timestamp: at(2),
    detailsJson: null,
    beforeJson: JSON.stringify({ sessionId: 'ses_lead', agentId: 'lead' }),
    afterJson: null,
  };
  const workerClaim = {
    action: 'task_claimed',
    sessionId: 'ses_w',
    timestamp: at(3),
    detailsJson: null,
    beforeJson: null,
    afterJson: JSON.stringify({ sessionId: 'ses_w', agentId: 'agent-w' }),
  };
  const H = 'e'.repeat(40);
  const marker = {
    action: TASK_CLAIM_DISPATCH_ACTION,
    sessionId: 'ses_lead',
    timestamp: at(3),
    detailsJson: JSON.stringify({ headSha: H, baseSha: H, clean: true }),
    beforeJson: null,
    afterJson: null,
  };
  const held = {
    claim: { sessionId: 'ses_w', agentId: 'agent-w', claimedAt: at(3), leaseExpiresAt: at(33) },
  };
  const lead = { sessionId: 'ses_lead', agentId: 'lead' };

  it('leaves out a dispatcher whose only hold was an expired take-over', () => {
    const authors = reviewAuthors(
      held,
      [takeover, release, workerClaim, marker],
      [],
      undefined,
      new Set([H]),
    );
    expect(authors).toEqual({ sessionIds: ['ses_old', 'ses_w'], agentIds: ['agent-w', 'lane-s'] });
    expect(reviewerIsAuthor(authors, lead)).toBe(false);
  });

  it('re-review: keeps the dispatcher an author when its recorded head is not cleared, not clean, or unknown', () => {
    const author = (
      rows: Parameters<typeof reviewAuthors>[1],
      cleared: Set<string> | null,
    ): boolean => reviewerIsAuthor(reviewAuthors(held, rows, [], undefined, cleared), lead);
    const rows = [takeover, release, workerClaim, marker];
    expect(author(rows, new Set([H]))).toBe(false);
    expect(author(rows, new Set())).toBe(true);
    expect(author(rows, null)).toBe(true);
    const dirty = {
      ...marker,
      detailsJson: JSON.stringify({ headSha: H, baseSha: H, clean: false }),
    };
    expect(author([takeover, release, workerClaim, dirty], new Set([H]))).toBe(true);
    const noHead = { ...marker, detailsJson: null };
    expect(author([takeover, release, workerClaim, noHead], new Set([H]))).toBe(true);
  });

  it('keeps the dispatcher an author without the marker, with any other claim, a trailer, a live take-over, or a take-over after the marker', () => {
    const author = (rows: Parameters<typeof reviewAuthors>[1], commits: string[] = []): boolean =>
      reviewerIsAuthor(reviewAuthors(held, rows, commits, undefined, new Set([H])), lead);
    expect(author([takeover, release, workerClaim])).toBe(true);
    const ownClaim = { ...workerClaim, sessionId: 'ses_lead', afterJson: takeover.afterJson };
    expect(author([ownClaim, takeover, release, workerClaim, marker])).toBe(true);
    expect(author([takeover, release, workerClaim, marker], ['x\n\nCleo-Session: ses_lead'])).toBe(
      true,
    );
    const live = { ...takeover, detailsJson: JSON.stringify({ leaseExpired: false }) };
    expect(author([live, release, workerClaim, marker])).toBe(true);
    expect(author([{ ...takeover, timestamp: at(9) }, release, workerClaim, marker])).toBe(true);
    // A marker written long after the take-over does not clear the holder.
    expect(author([takeover, release, workerClaim, { ...marker, timestamp: at(30) }])).toBe(true);
    // Still holding the task: an author.
    expect(
      reviewerIsAuthor(
        reviewAuthors(
          { claim: { ...held.claim, sessionId: 'ses_lead' } },
          [takeover, workerClaim, marker],
          [],
        ),
        lead,
      ),
    ).toBe(true);
  });
});

describe('the hand-off head is judged by ancestry, never by commit dates (T15055 re-review)', () => {
  let repo: string;
  const git = (args: string[], env: Record<string, string> = {}): string =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf-8', env: { ...process.env, ...env } },
    ).trim();
  const commit = (msg: string, env: Record<string, string> = {}): string => {
    git(['commit', '--allow-empty', '-q', '-m', msg], env);
    return git(['rev-parse', 'HEAD']);
  };
  const prCommits = (base: string, head: string): string[] =>
    git(['rev-list', head, '^' + base])
      .split('\n')
      .filter((l) => l !== '');

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'cleo-t15055-'));
    git(['init', '-q', '-b', 'main']);
    const base = commit('base');
    git(['update-ref', 'refs/remotes/origin/main', base]);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('a clean hand-off: no task branch yet, the worker starts from the base and every PR commit descends from it', () => {
    const spawn = probeSpawnHead(repo, 'T1');
    const base = git(['rev-parse', 'refs/remotes/origin/main']);
    expect(spawn).toEqual({ headSha: base, baseSha: base, clean: true });
    git(['checkout', '-q', '-b', 'task/T1', base]);
    commit('worker 1');
    const head = commit('worker 2');
    expect(prCommitsDescendFrom(repo, base, head, prCommits(base, head))).toBe(true);
  });

  it('a lead commit on the task branch before the spawn makes the head unclean', () => {
    const base = git(['rev-parse', 'refs/remotes/origin/main']);
    git(['checkout', '-q', '-b', 'task/T1', base]);
    const lead = commit('lead work');
    const spawn = probeSpawnHead(repo, 'T1');
    expect(spawn).toEqual({ headSha: lead, baseSha: base, clean: false });
    const head = commit('worker');
    // From the base, the lead's commit is one of the PR's: the check would count it too.
    expect(prCommits(base, head)).toContain(lead);
  });

  it('a postdated lead commit is caught by ancestry whatever its dates say', () => {
    const base = git(['rev-parse', 'refs/remotes/origin/main']);
    git(['checkout', '-q', '-b', 'task/T1', base]);
    const future = '2099-01-01T00:00:00Z';
    const lead = commit('lead work, postdated', {
      GIT_AUTHOR_DATE: future,
      GIT_COMMITTER_DATE: future,
    });
    expect(probeSpawnHead(repo, 'T1')).toMatchObject({ headSha: lead, clean: false });
    // Recorded from a clean base instead, a PR that still carries the lead commit, or a head
    // that does not descend from the recorded one, is refused.
    const head = commit('worker');
    git(['checkout', '-q', '-b', 'other', base]);
    const stray = commit('unrelated');
    expect(prCommitsDescendFrom(repo, head, stray, [stray])).toBe(false);
    expect(prCommitsDescendFrom(repo, lead, head, [lead, head])).toBe(false);
  });
});

describe('judgeReviewVerdicts (T14122)', () => {
  const v = (ac: string, verdict: 'met' | 'unmet', headSha: string, at: string): ReviewVerdict => ({
    id: `${ac}-${at}`,
    taskId: 'T001',
    ac,
    acId: '',
    prNumber: 7,
    headSha,
    verdict,
    reason: verdict === 'met' ? 'implemented' : 'not implemented',
    reviewer: { sessionId: 'ses_r', agentId: null },
    authors: { sessionIds: ['ses_a'], agentIds: [] },
    packetSha256: '',
    createdAt: at,
  });

  it('counts only the latest verdict on the head, and names missing, unmet and stale criteria', () => {
    const verdicts = [
      v('AC1', 'unmet', HEAD, '2026-10-28T10:00:00Z'),
      // T14128: a met clears the earlier unmet only by answering it.
      { ...v('AC1', 'met', HEAD, '2026-10-28T11:00:00Z'), answers: 'AC1-2026-10-28T10:00:00Z' },
      v('AC2', 'unmet', HEAD, '2026-10-28T11:00:00Z'),
      v('AC3', 'met', NEXT, '2026-10-28T09:00:00Z'),
    ];
    expect(judgeReviewVerdicts(verdicts, ['AC1', 'AC2', 'AC3', 'AC4'], HEAD)).toEqual({
      headSha: HEAD,
      met: ['AC1'],
      gaps: [
        {
          ac: 'AC2',
          kind: 'unmet',
          reason:
            'AC2: reviewed unmet on head aaaaaaa (verdict AC2-2026-10-28T11:00:00Z): not implemented',
        },
        {
          ac: 'AC3',
          kind: 'stale',
          reason: 'AC3: no verdict on head aaaaaaa (latest is for bbbbbbb)',
        },
        { ac: 'AC4', kind: 'missing', reason: 'AC4: no verdict on head aaaaaaa' },
      ],
    });
  });

  it('a verdict binds its criterion text: an edit after it invalidates it, whitespace does not, a legacy verdict is judged as before (T14259)', () => {
    const bound = {
      ...v('AC1', 'met', HEAD, '2026-10-28T11:00:00Z'),
      acTextSha256: acTextSha256('list accepts a limit option'),
    };
    const legacy = v('AC2', 'met', HEAD, '2026-10-28T11:00:00Z');
    const judge = (ac1: string) =>
      judgeReviewVerdicts(
        [bound, legacy],
        ['AC1', 'AC2'],
        HEAD,
        new Map([
          ['AC1', ac1],
          ['AC2', 'edited, but this verdict predates the binding'],
        ]),
      );
    expect(judge('list accepts a limit option').met).toEqual(['AC1', 'AC2']);
    expect(judge('  list accepts   a limit\noption ').met).toEqual(['AC1', 'AC2']);
    expect(judge('list accepts a limit option of at most 100').gaps).toEqual([
      {
        ac: 'AC1',
        kind: 'edited',
        reason:
          'AC1: edited after verdict AC1-2026-10-28T11:00:00Z on head aaaaaaa; review it again',
      },
    ]);
  });

  it('a verdict whose reviewer is among its recorded authors counts for nothing', () => {
    const own = {
      ...v('AC1', 'met', HEAD, '2026-10-28T11:00:00Z'),
      reviewer: { sessionId: 'ses_a', agentId: null },
    };
    expect(judgeReviewVerdicts([own], ['AC1'], HEAD)).toEqual({
      headSha: HEAD,
      met: [],
      gaps: [
        {
          ac: 'AC1',
          kind: 'author',
          reason: "AC1: reviewed by the task's own author on head aaaaaaa; review independently",
        },
      ],
    });
  });
});

describe('the pre-merge check (T14122)', () => {
  it('reports each criterion on the current head; a push after review makes the verdicts stale', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    for (const [ac, verdict] of [
      ['AC1', 'met'],
      ['AC2', 'unmet'],
    ] as const) {
      await recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: 'T001',
          ac,
          verdict,
          reason: verdict === 'met' ? 'list slices to the limit' : 'no negative-limit check',
          packetSha256: packet.packetSha256,
        },
        { deps: stubGh([HEAD]) },
      );
    }
    const [onHead] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps: stubGh([HEAD]) });
    expect(onHead).toMatchObject({
      taskId: 'T001',
      met: ['AC1'],
      gaps: [{ ac: 'AC2', kind: 'unmet' }],
    });
    const [pushed] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps: stubGh([NEXT]) });
    expect(pushed?.met).toEqual([]);
    expect(pushed?.gaps.map((g) => g.kind)).toEqual(['stale', 'stale']);
    const [narrowed] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      acs: ['AC1'],
      deps: stubGh([HEAD]),
    });
    expect(narrowed).toMatchObject({ met: ['AC1'], gaps: [] });
  });
});

describe('the pre-merge check scopes to the criteria a PR claims (T14830)', () => {
  const withBody = (body: string | null): ReviewDeps => ({
    ...stubGh([HEAD]),
    prBody: async () => body,
  });

  async function reviewAc(ac: 'AC1' | 'AC2'): Promise<void> {
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac,
        verdict: 'met',
        reason: 'the diff delivers it',
        packetSha256: packet.packetSha256,
      },
      { deps: stubGh([HEAD]) },
    );
  }

  beforeEach(async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
  });

  it('a PR that closes AC1 only is ready with AC1 met, and AC2 is listed as notClaimed (the #3095 shape)', async () => {
    await reviewAc('AC1');
    const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      claimedFromBody: true,
      deps: withBody('Closes: T001 AC1\n\nnotes'),
    });
    expect(check).toMatchObject({ met: ['AC1'], gaps: [], notClaimed: ['AC2'] });
  });

  it('a claimed criterion without a verdict is still a gap', async () => {
    await reviewAc('AC1');
    const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      claimedFromBody: true,
      deps: withBody('Closes: T001 AC1,AC2'),
    });
    expect(check?.gaps.map((g) => g.ac)).toEqual(['AC2']);
    expect(check?.notClaimed).toEqual([]);
  });

  it('no AC list on the line, no readable body or an unparseable line requires every criterion', async () => {
    await reviewAc('AC1');
    for (const body of ['Refs: T001', 'nothing here', 'Closes: T001 AC1,*', null]) {
      const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], {
        claimedFromBody: true,
        deps: withBody(body),
      });
      expect(check?.gaps.map((g) => g.ac)).toEqual(['AC2']);
      expect(check?.notClaimed).toEqual([]);
    }
  });

  it('a named criterion the task does not have (AC9, AC0) falls back to requiring every criterion (T14830 review)', async () => {
    await reviewAc('AC1');
    for (const body of ['Closes: T001 AC9', 'Closes: T001 AC0', 'Closes: T001 AC1,AC9']) {
      const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], {
        claimedFromBody: true,
        deps: withBody(body),
      });
      expect(check?.gaps.map((g) => g.ac)).toEqual(['AC2']);
      expect(check?.notClaimed).toEqual([]);
    }
    const [explicit] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      acs: ['AC9'],
      deps: withBody(null),
    });
    expect(explicit?.gaps.map((g) => g.ac)).toEqual(['AC2']);
  });

  it('a task with no criteria has an empty required set and is never ready (T14830 review)', async () => {
    await seedTasks(env.accessor, [
      {
        id: 'T002',
        title: 'no criteria',
        type: 'task',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
    ]);
    const [check] = await checkPrReviews(env.tempDir, 7, ['T002'], {
      claimedFromBody: true,
      deps: withBody('Closes: T002'),
    });
    expect(check?.met).toEqual([]);
    expect(check?.gaps.map((g) => g.ac)).toEqual(['*']);
  });

  it('without claimedFromBody (and with an explicit --ac) the body is not read', async () => {
    await reviewAc('AC1');
    const deps = withBody('Closes: T001 AC1');
    const [all] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps });
    expect(all?.gaps.map((g) => g.ac)).toEqual(['AC2']);
    const [explicit] = await checkPrReviews(env.tempDir, 7, ['T001'], { acs: ['AC1'], deps });
    expect(explicit).toMatchObject({ gaps: [], notClaimed: ['AC2'] });
  });
});

/**
 * AC5 proof (T14122): a reviewer agent with no other context was given only
 * this fixture's packet (the two criteria and the `src/list.ts` diff; the
 * changeset with the author's `Closes: T001 AC1,AC2` withheld) and returned
 * these verdicts verbatim on 2026-10-28. Recorded under the reviewer's own
 * session, the check finds AC2 unmet: the reviewer caught the criterion the
 * diff does not implement.
 */
const REVIEWER_VERDICTS = [
  {
    ac: 'AC1',
    verdict: 'met',
    reason:
      'The diff adds an optional `limit` to `opts` and returns `items.slice(0, opts.limit)` when it is set, so the result has at most `limit` items for any non-negative limit.',
  },
  {
    ac: 'AC2',
    verdict: 'unmet',
    reason:
      'The diff never checks for a negative limit and never raises E_VALIDATION, so a negative value goes straight to `slice(0, n)` and silently drops items from the end.',
  },
] as const;

describe('AC5 proof: an independent reviewer catches the unmet criterion (T14122)', () => {
  it('records the reviewer agent’s verdicts and the check reports AC2 unmet', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    expect(packet.diff).not.toContain('Closes:');
    for (const v of REVIEWER_VERDICTS) {
      await recordReviewVerdict(
        env.tempDir,
        { prNumber: 7, taskId: 'T001', ...v, packetSha256: packet.packetSha256 },
        { deps: stubGh([HEAD]) },
      );
    }
    const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], { deps: stubGh([HEAD]) });
    expect(check?.met).toEqual(['AC1']);
    expect(check?.gaps).toEqual([
      {
        ac: 'AC2',
        kind: 'unmet',
        reason: expect.stringMatching(
          /^AC2: reviewed unmet on head aaaaaaa \(verdict [0-9a-f-]{36}\): /,
        ),
      },
    ]);
  });
});

describe('review-shopping guard (T14128)', () => {
  const at = (n: number): string => `2026-10-28T1${n}:00:00Z`;
  const v = (
    id: string,
    verdict: 'met' | 'unmet',
    n: number,
    over: Partial<ReviewVerdict> = {},
  ): ReviewVerdict => ({
    id,
    taskId: 'T001',
    ac: 'AC2',
    acId: '',
    prNumber: 7,
    headSha: HEAD,
    verdict,
    reason: `${verdict} by ${id}`,
    reviewer: { sessionId: `ses_${id}`, agentId: null },
    authors: { sessionIds: ['ses_author'], agentIds: [] },
    packetSha256: '',
    createdAt: at(n),
    ...over,
  });

  it('a later met that does not answer a non-author unmet leaves the criterion unmet, naming the verdict', () => {
    const j = judgeReviewVerdicts([v('u1', 'unmet', 1), v('m1', 'met', 2)], ['AC2'], HEAD);
    expect(j.met).toEqual([]);
    expect(j.gaps).toEqual([
      {
        ac: 'AC2',
        kind: 'unmet',
        reason: 'AC2: a later met on head aaaaaaa does not answer unmet verdict u1: unmet by u1',
      },
    ]);
  });

  it('a met that answers the unmet by id clears it', () => {
    const j = judgeReviewVerdicts(
      [v('u1', 'unmet', 1), v('m1', 'met', 2, { answers: 'u1' })],
      ['AC2'],
      HEAD,
    );
    expect(j).toMatchObject({ met: ['AC2'], gaps: [] });
  });

  it("an unmet from the task's own author is ignored, like any author verdict", () => {
    const own = v('u0', 'unmet', 1, { reviewer: { sessionId: 'ses_author', agentId: null } });
    expect(judgeReviewVerdicts([own, v('m1', 'met', 2)], ['AC2'], HEAD)).toMatchObject({
      met: ['AC2'],
      gaps: [],
    });
  });

  it('recordReviewVerdict records --answers, and refuses one naming no unmet verdict on this head', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    const base = {
      prNumber: 7,
      taskId: 'T001',
      ac: 'AC2',
      packetSha256: packet.packetSha256,
    };
    const deps = { deps: stubGh([HEAD]) };
    const unmet = await recordReviewVerdict(
      env.tempDir,
      { ...base, verdict: 'unmet', reason: 'no negative-limit check' },
      deps,
    );
    await expect(
      recordReviewVerdict(
        env.tempDir,
        { ...base, verdict: 'met', reason: 'fine', answers: 'no-such-id' },
        deps,
      ),
    ).rejects.toThrow(/--answers no-such-id names no unmet verdict on AC2 of T001/);
    await expect(
      recordReviewVerdict(
        env.tempDir,
        { ...base, verdict: 'unmet', reason: 'still no', answers: unmet.id },
        deps,
      ),
    ).rejects.toThrow(/or the new verdict is not met/);
    // A second reviewer answers the first one's finding (T14137 reports the pair).
    await bindTestSession(env, 'ses_20260930000000_c1c1c1');
    const answer = await recordReviewVerdict(
      env.tempDir,
      {
        ...base,
        verdict: 'met',
        reason: `answers ${unmet.id}: the negative-limit check exists in list()`,
        answers: unmet.id,
      },
      deps,
    );
    expect(answer.answers).toBe(unmet.id);
    expect((await reviewVerdictsFor(env.tempDir, 'T001', 7)).map((x) => x.id)).toEqual([
      unmet.id,
      answer.id,
    ]);
    const [check] = await checkPrReviews(env.tempDir, 7, ['T001'], {
      acs: ['AC2'],
      deps: stubGh([HEAD]),
    });
    expect(check).toMatchObject({ met: ['AC2'], gaps: [] });
    // T14137: the check shows who answered whose finding, and both reviewers.
    expect(answer.reviewer.sessionId).not.toBe(unmet.reviewer.sessionId);
    expect(check?.answered).toEqual([
      {
        ac: 'AC2',
        unmet: { id: unmet.id, reviewer: unmet.reviewer },
        met: { id: answer.id, reviewer: answer.reviewer },
      },
    ]);
  });
});

describe('the merge sweep linkage: a Closes: line plus non-author verdicts (T14259)', () => {
  /** The #1062/T11791 shape: a child delivered by its parent's PR, declaring files the PR never touched. */
  const parentPr = {
    title: 'feat(M6): the parent epic delivers its children',
    body: 'Parent work.\n\nCloses: T001 AC1,AC2',
    headRefName: 'task/T999-parent',
    changedPaths: ['packages/parent/src/a.ts'],
    changedFileCount: 1,
  };
  const child = {
    task: {
      id: 'T001',
      kind: 'work' as const,
      labels: [],
      files: ['packages/child/src/only.ts'],
      acceptance: [],
    },
    gates: ['implemented' as const],
    criteria: [],
  };

  it('the old rule refuses the child; the line and the verdicts link it', () => {
    expect(checkPrTaskLinkage(7, parentPr, child)?.codeName).toBe('E_EVIDENCE_CONTENT_MISMATCH');
    expect(checkPrTaskLinkage(7, parentPr, child, undefined, true)).toBeNull();
  });

  it('closes with met verdicts on every named criterion; an edit after the verdicts refuses, whitespace does not', async () => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
    const link = (body = parentPr.body) =>
      reviewedDirectiveLinkage(7, body, HEAD, env.tempDir, 'T001');
    expect(await link()).toBe(false);
    for (const ac of ['AC1', 'AC2']) {
      const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
      await recordReviewVerdict(
        env.tempDir,
        {
          prNumber: 7,
          taskId: 'T001',
          ac,
          verdict: 'met',
          reason: 'The parent PR delivers it.',
          packetSha256: packet.packetSha256,
        },
        { deps: stubGh([HEAD]) },
      );
    }
    expect(await link()).toBe(true);
    // No line naming the task links nothing, whatever the verdicts.
    expect(await link('Parent work, no lines.')).toBe(false);
    expect(await link('Closes: T002 AC1')).toBe(false);
    const rewrite = async (text: string) => {
      const row = (await env.accessor.getAcRows('T001')).find((r) => r.ordinal === 2);
      if (row === undefined) throw new Error('AC2 row missing');
      await env.accessor.transaction(async (tx) => {
        await tx.updateAcRows([
          {
            id: row.id,
            taskId: 'T001',
            ordinal: 2,
            text,
            kind: 'text',
            sourceKey: 'direct:2',
            targetTaskId: null,
            projection: 'legacy',
          },
        ]);
      });
    };
    await rewrite('  a negative limit is rejected   with E_VALIDATION ');
    expect(await link()).toBe(true);
    await rewrite('a negative or zero limit is rejected with E_VALIDATION');
    expect(await link()).toBe(false);
  });
});

describe("a reviewer's later met supersedes their own earlier unmet (T14825)", () => {
  const v = (
    id: string,
    verdict: 'met' | 'unmet',
    n: number,
    reviewer: { sessionId: string; agentId: string | null },
  ): ReviewVerdict => ({
    id,
    taskId: 'T001',
    ac: 'AC2',
    acId: '',
    prNumber: 7,
    headSha: HEAD,
    verdict,
    reason: `${verdict} by ${id}`,
    reviewer,
    authors: { sessionIds: ['ses_author'], agentIds: [] },
    packetSha256: '',
    createdAt: `2026-10-28T1${n}:00:00Z`,
  });
  const alice = { sessionId: 'ses_alice', agentId: 'alice' };

  it('the same session needs no --answers', () => {
    const j = judgeReviewVerdicts(
      [v('u1', 'unmet', 1, alice), v('m1', 'met', 2, alice)],
      ['AC2'],
      HEAD,
    );
    expect(j).toMatchObject({ met: ['AC2'], gaps: [] });
  });

  it('the same agent in a new session needs no --answers', () => {
    const later = { sessionId: 'ses_alice_again', agentId: 'alice' };
    const j = judgeReviewVerdicts(
      [v('u1', 'unmet', 1, alice), v('m1', 'met', 2, later)],
      ['AC2'],
      HEAD,
    );
    expect(j).toMatchObject({ met: ['AC2'], gaps: [] });
  });

  it("another reviewer's met still does not clear it, and a later unmet from the same reviewer still counts", () => {
    const bob = { sessionId: 'ses_bob', agentId: 'bob' };
    const other = judgeReviewVerdicts(
      [v('u1', 'unmet', 1, alice), v('m1', 'met', 2, bob)],
      ['AC2'],
      HEAD,
    );
    expect(other.met).toEqual([]);
    expect(other.gaps[0]).toMatchObject({ kind: 'unmet' });
    const reversed = judgeReviewVerdicts(
      [v('m1', 'met', 1, alice), v('u1', 'unmet', 2, alice)],
      ['AC2'],
      HEAD,
    );
    expect(reversed.met).toEqual([]);
  });

  it('two reviewers with no agent id are told apart by session', () => {
    const a = { sessionId: 'ses_a', agentId: null };
    const b = { sessionId: 'ses_b', agentId: null };
    expect(
      judgeReviewVerdicts([v('u1', 'unmet', 1, a), v('m1', 'met', 2, b)], ['AC2'], HEAD).met,
    ).toEqual([]);
  });
});

describe('cleo review approve (T14825)', () => {
  const body = (line: string): string => `Delivers the limit option.\n\n${line}\n`;
  const gh = (prBody: string | null): ReviewDeps => ({
    ...stubGh([HEAD]),
    prHead: async () => HEAD,
    prBody: async () => prBody,
  });
  const asReviewer = async (): Promise<void> => {
    await env.accessor.claimTask('T001', {
      sessionId: 'ses_author',
      agentId: 'agent-author',
      mode: 'acquire',
    });
    await bindTestSession(env);
    vi.stubEnv('CLEO_AGENT_ID', 'agent-reviewer');
  };

  it('records a met verdict for every criterion the Closes: line names, on the current head', async () => {
    await asReviewer();
    const result = await approvePr(
      env.tempDir,
      { prNumber: 7, reason: 'the diff adds the limit and the negative check' },
      { deps: gh(body('Closes: T001 AC1,AC2')) },
    );
    expect(result.headSha).toBe(HEAD);
    expect(result.recorded).toMatchObject([{ taskId: 'T001', acs: ['AC1', 'AC2'] }]);
    expect(result.checks[0]).toMatchObject({ met: ['AC1', 'AC2'], gaps: [] });
    const stored = await reviewVerdictsFor(env.tempDir, 'T001', 7);
    expect(stored.map((x) => [x.ac, x.verdict, x.headSha])).toEqual([
      ['AC1', 'met', HEAD],
      ['AC2', 'met', HEAD],
    ]);
    expect(stored[0]?.reviewer.sessionId).toBe(BOUND_TEST_SESSION_ID);
  });

  it('a Refs: line approves only the criteria it names', async () => {
    await asReviewer();
    const result = await approvePr(
      env.tempDir,
      { prNumber: 7, reason: 'the limit option is implemented' },
      { deps: gh(body('Refs: T001 AC1')) },
    );
    expect(result.recorded[0]?.acs).toEqual(['AC1']);
    // T14830 (#3098): the check after approve judges what the PR claims, as `review check` does;
    // AC2 is listed as not claimed, not reported as a gap.
    expect(result.checks[0]?.gaps).toEqual([]);
    expect(result.checks[0]?.notClaimed).toEqual(['AC2']);
  });

  it('--task approves every criterion of the named tasks without reading the body', async () => {
    await asReviewer();
    const result = await approvePr(
      env.tempDir,
      { prNumber: 7, reason: 'checked both criteria in the diff', taskIds: ['T001'] },
      { deps: gh(null) },
    );
    expect(result.recorded[0]?.acs).toEqual(['AC1', 'AC2']);
  });

  it("refuses the task's own author and records nothing", async () => {
    await env.accessor.claimTask('T001', {
      sessionId: BOUND_TEST_SESSION_ID,
      agentId: null,
      mode: 'acquire',
    });
    await bindTestSession(env);
    await expect(
      approvePr(
        env.tempDir,
        { prNumber: 7, reason: 'looks right to me, the author' },
        { deps: gh(body('Closes: T001 AC1,AC2')) },
      ),
    ).rejects.toThrow(/is an author of T001.*nothing was recorded/s);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
  });

  it('refuses an empty reason, a PR that names no task, and a criterion the task lacks, with nothing recorded', async () => {
    await asReviewer();
    await expect(
      approvePr(env.tempDir, { prNumber: 7, reason: '  ' }, { deps: gh(body('Closes: T001 AC1')) }),
    ).rejects.toThrow(/needs --reason/);
    await expect(
      approvePr(
        env.tempDir,
        { prNumber: 7, reason: 'reviewed the whole diff' },
        { deps: gh('just a refactor') },
      ),
    ).rejects.toThrow(/names no task/);
    await expect(
      approvePr(
        env.tempDir,
        { prNumber: 7, reason: 'reviewed the whole diff' },
        { deps: gh(body('Closes: T001 AC1,AC9')) },
      ),
    ).rejects.toThrow(/T001 has no AC9/);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([]);
  });

  it('a reviewer who found AC2 unmet and then approves needs no --answers', async () => {
    await asReviewer();
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', stubGh([HEAD]));
    await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC2',
        verdict: 'unmet',
        reason: 'no negative-limit check',
        packetSha256: packet.packetSha256,
      },
      { deps: stubGh([HEAD]) },
    );
    const result = await approvePr(
      env.tempDir,
      { prNumber: 7, reason: 'the author fixed AC2; rechecked the diff' },
      { deps: gh(body('Closes: T001 AC1,AC2')) },
    );
    expect(result.checks[0]).toMatchObject({ met: ['AC1', 'AC2'], gaps: [] });
  });
});

describe('identityKey folding (T14859)', () => {
  it('an accent, a decomposed accent, a zero-width character, a BOM and whitespace do not change the key', () => {
    expect(identityKey('Cl\u00E9o-Dev')).toBe('cleodev');
    expect(identityKey('Cle\u0301o-Dev')).toBe('cleodev');
    expect(identityKey('Cl\u00E9o-Dev@mac-mini')).toBe('cleodev');
    expect(identityKey('cleo\u200B-dev')).toBe('cleodev');
    expect(identityKey('cleo\u200D\u2060dev')).toBe('cleodev');
    expect(identityKey('\uFEFFcleo\u00ADdev')).toBe('cleodev');
    expect(identityKey('  cleo \t dev\n')).toBe('cleodev');
    expect(identityKey('Cl\u00E9o D\u00EBv')).toBe('cleodev');
  });

  it('accents combine with look-alike folding', () => {
    expect(identityKey('\u0441l\u00E9o-dev')).toBe('cleodev');
  });

  it('a handle with no Latin letter or digit keeps a non-empty key, so two CJK-only agents differ', () => {
    const a = identityKey('\u5168\u6808\u5DE5\u7A0B\u5E08');
    const b = identityKey('\u6D4B\u8BD5\u5458');
    expect(a).not.toBe('');
    expect(b).not.toBe('');
    expect(a).not.toBe(b);
    expect(identityKey('\u5168\u6808@mac-mini')).toBe(identityKey('\u5168\u6808@laptop'));
    expect(identityKey('\u5168 \u200B\u6808')).toBe(identityKey('\u5168\u6808'));
    expect(identityKey('\uFF21\uFF22')).toBe('ab');
  });

  it('a punctuation-only handle falls back to the lowercased raw string, never empty', () => {
    expect(identityKey('--')).toBe('--');
    expect(identityKey('')).toBe('');
  });

  it('T14885: the generated UTS #39 table decides look-alikes, not a hand-picked list', () => {
    // UTS #39 maps г→r, γ→y and η→n, so they fold; п maps to π, not n, so it does not.
    expect(identityKey('\u0433')).toBe('r');
    expect(identityKey('\u03B3')).toBe('y');
    expect(identityKey('\u03B7')).toBe('n');
    expect(identityKey('\u043F')).not.toBe('n');
    expect(identityKey('\u043F\u0433')).not.toBe('');
    expect(identityKey('\u043Deo')).toBe('heo');
    expect(identityKey('\u0441leo-dev')).toBe('cleodev');
  });

  it('a handle that keeps a non-Latin letter after folding is not reduced to its Latin letters or digits', () => {
    // Review of #3114: 全栈-1, 测试-1 and 1 all folded to '1'; иван folded to 'bah'.
    expect(identityKey('\u5168\u6808-1')).not.toBe('1');
    expect(identityKey('\u5168\u6808-1')).not.toBe(identityKey('\u6D4B\u8BD5-1'));
    expect(identityKey('\u5168\u6808-1')).not.toBe(identityKey('\u5168\u6808'));
    expect(identityKey('\u6D4B\u8BD5-1')).not.toBe('1');
    expect(identityKey('\u0438\u0432\u0430\u043D')).not.toBe('bah');
    expect(identityKey('\u0438\u0432\u0430\u043D')).not.toBe(identityKey('bah'));
    expect(identityKey('\u043F1')).not.toBe('1');
    // The same handle, spelled with a different host or zero-width character, is still one key.
    expect(identityKey('\u5168\u6808-1@mac-mini')).toBe(identityKey('\u5168\u6808-1'));
    expect(identityKey('\u5168\u200B\u6808-1')).toBe(identityKey('\u5168\u6808-1'));
  });

  it('a look-alike letter still folds when the handle also has a foreign letter that is not a look-alike', () => {
    // Review of #3114 at 3f9bc19c: the raw NFKC fallback skipped confusable and accent folding.
    expect(identityKey('\u0441leo-\u0438')).toBe(identityKey('cleo-\u0438'));
    expect(identityKey('\u0430lice\u0434')).toBe(identityKey('alice\u0434'));
    expect(identityKey('\u03BFrca\u03BB')).toBe(identityKey('orca\u03BB'));
    expect(identityKey('caf\u00E9\u0438')).toBe(identityKey('cafe\u0438'));
    expect(
      reviewerIsAuthor(
        { sessionIds: [], agentIds: ['cleo-\u0438'] },
        { sessionId: null, agentId: '\u0441leo-\u0438' },
      ),
    ).toBe(true);
    expect(
      reviewerIsAuthor(
        { sessionIds: [], agentIds: ['alice\u0434'] },
        { sessionId: null, agentId: '\u0430lice\u0434' },
      ),
    ).toBe(true);
    expect(
      reviewerIsAuthor(
        { sessionIds: [], agentIds: ['orca\u03BB'] },
        { sessionId: null, agentId: '\u03BFrca\u03BB' },
      ),
    ).toBe(true);
    expect(
      reviewerIsAuthor(
        { sessionIds: [], agentIds: ['cafe\u0438'] },
        { sessionId: null, agentId: 'caf\u00E9\u0438' },
      ),
    ).toBe(true);
    // Different foreign letters stay different agents.
    expect(identityKey('cleo-\u0438')).not.toBe(identityKey('cleo-\u0434'));
  });

  it('a handle whose letters all fold to a-z still folds as before', () => {
    expect(identityKey('\u0441leo-d\u0435v')).toBe('cleodev');
    expect(identityKey('\u043Deo-dev')).toBe('heodev');
  });
});

describe('judgeReviewVerdicts compares reviewers by folded key (T14859)', () => {
  type Reviewer = { sessionId: string | null; agentId: string | null };
  const v = (
    id: string,
    verdict: 'met' | 'unmet',
    n: number,
    reviewer: Reviewer,
  ): ReviewVerdict => ({
    id,
    taskId: 'T001',
    ac: 'AC2',
    acId: '',
    prNumber: 7,
    headSha: HEAD,
    verdict,
    reason: verdict + ' by ' + id,
    reviewer,
    authors: { sessionIds: ['ses_author'], agentIds: [] },
    packetSha256: '',
    createdAt: '2026-10-28T1' + n + ':00:00Z',
  });
  const judge = (verdicts: ReviewVerdict[]) => judgeReviewVerdicts(verdicts, ['AC2'], HEAD);

  it('the same agent spelled with an accent or a zero-width character is one reviewer', () => {
    const plain = { sessionId: 'ses_1', agentId: 'alice' };
    for (const agentId of ['Alic\u00E9', 'ali\u200Bce', 'ALICE@mac-mini']) {
      const later = { sessionId: 'ses_' + agentId.length + 'x', agentId };
      const j = judge([v('u1', 'unmet', 1, plain), v('m1', 'met', 2, later)]);
      // "Alicé" folds to alice; the others are alice by zero-width or host.
      expect(j).toMatchObject({ met: ['AC2'], gaps: [] });
    }
  });

  it('a different agent whose handle is only similar is still another reviewer', () => {
    const j = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: 'alice' }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: 'alicia' }),
    ]);
    expect(j.met).toEqual([]);
    expect(j.gaps[0]).toMatchObject({ kind: 'unmet' });
  });

  it('two verdicts that both lack a session id or an agent id are not one reviewer', () => {
    const j = judge([
      v('u1', 'unmet', 1, { sessionId: null, agentId: 'alice' }),
      v('m1', 'met', 2, { sessionId: null, agentId: 'bob' }),
    ]);
    expect(j.met).toEqual([]);
    expect(j.gaps[0]).toMatchObject({ kind: 'unmet' });
    const noAgent = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: null }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: null }),
    ]);
    expect(noAgent.met).toEqual([]);
  });

  it('two CJK-only agents are two reviewers, and one agent spelled in full-width is one', () => {
    const a = { sessionId: 'ses_1', agentId: '\u5168\u6808' };
    const other = { sessionId: 'ses_2', agentId: '\u6D4B\u8BD5' };
    expect(judge([v('u1', 'unmet', 1, a), v('m1', 'met', 2, other)]).met).toEqual([]);
    const sameAgain = { sessionId: 'ses_3', agentId: '\u5168\u6808' };
    expect(judge([v('u1', 'unmet', 1, a), v('m1', 'met', 2, sameAgain)]).met).toEqual(['AC2']);
  });
  it('a met from 测试-1 does not clear an unmet from 全栈-1, and a met from bah does not clear one from иван', () => {
    const cjk = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: '\u5168\u6808-1' }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: '\u6D4B\u8BD5-1' }),
    ]);
    expect(cjk.met).toEqual([]);
    expect(cjk.gaps[0]).toMatchObject({ kind: 'unmet' });
    const digit = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: '\u5168\u6808-1' }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: '1' }),
    ]);
    expect(digit.met).toEqual([]);
    const cyr = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: '\u0438\u0432\u0430\u043D' }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: 'bah' }),
    ]);
    expect(cyr.met).toEqual([]);
    expect(cyr.gaps[0]).toMatchObject({ kind: 'unmet' });
    // The same agent again is still one reviewer.
    const again = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: '\u5168\u6808-1' }),
      v('m1', 'met', 2, { sessionId: 'ses_3', agentId: '\u5168\u6808-1' }),
    ]);
    expect(again.met).toEqual(['AC2']);
  });

  it("ids that fold to nothing (' ', a zero-width space) are never the same reviewer", () => {
    const j = judge([
      v('u1', 'unmet', 1, { sessionId: 'ses_1', agentId: ' ' }),
      v('m1', 'met', 2, { sessionId: 'ses_2', agentId: '\u200B' }),
    ]);
    expect(j.met).toEqual([]);
    expect(j.gaps[0]).toMatchObject({ kind: 'unmet' });
    const sessions = judge([
      v('u1', 'unmet', 1, { sessionId: ' ', agentId: null }),
      v('m1', 'met', 2, { sessionId: '\u200B', agentId: null }),
    ]);
    expect(sessions.met).toEqual([]);
  });
});

describe('identityKey (T14850 B5)', () => {
  it('normalizes case, separators and a trailing @host, and matches sessions or agents', () => {
    for (const spelling of ['CleoDev', 'cleo-dev', 'CLEO_DEV', 'cleo.dev', 'cleo-dev@mac-mini']) {
      expect(identityKey(spelling)).toBe('cleodev');
    }
    expect(identityKey('@cleo-dev')).toBe('cleodev');
    expect(identityKey('agentmbx-dev')).not.toBe('cleodev');
    const authors = { sessionIds: ['ses_a'], agentIds: ['cleo-dev'] };
    expect(reviewerIsAuthor(authors, { sessionId: 'ses_b', agentId: 'CleoDev@mac' })).toBe(true);
    expect(reviewerIsAuthor(authors, { sessionId: 'ses_b', agentId: null })).toBe(false);
    expect(reviewerIsAuthor(authors, { sessionId: 'ses_b', agentId: 'agentmbx-dev' })).toBe(false);
  });
});

describe('identityKey folds through the UTS #39 confusables table (T14885)', () => {
  it('folds capital Greek Ι and Cyrillic І to i, like ASCII I, so a capital-I spoof is refused (T14885 review)', () => {
    expect(identityKey('\u0399van-dev')).toBe(identityKey('Ivan-dev'));
    expect(identityKey('\u0406van-dev')).toBe(identityKey('Ivan-dev'));
    expect(identityKey('\u03B9van-dev')).toBe(identityKey('Ivan-dev'));
    expect(identityKey('\u0456van-dev')).toBe(identityKey('Ivan-dev'));
  });
  it('folds look-alikes from scripts the old table missed', () => {
    // Armenian օ, Cherokee Ꭺ, dotless ı, small-capital ᴄ, Latin alpha ɑ.
    expect(identityKey('cle\u0585-dev')).toBe('cleodev');
    expect(identityKey('\u13AAgent')).toBe('agent');
    expect(identityKey('cl\u0131o')).toBe(identityKey('clio'));
    expect(identityKey('\u1D04leo-dev')).toBe('cleodev');
    expect(identityKey('\u0251gent')).toBe('agent');
    // ʼ (a modifier letter) folds to an apostrophe, which the key drops.
    expect(identityKey('cleo\u02BCdev')).toBe('cleodev');
  });

  it('strips the Hangul fillers and other default-ignorable characters as invisible', () => {
    for (const filler of ['\u3164', '\u115F', '\u1160', '\uFFA0', '\u034F', '\uFE0F']) {
      expect(identityKey('cleo' + filler + '-dev')).toBe('cleodev');
    }
    // A handle made only of fillers folds to nothing, so it can never match a reviewer.
    expect(identityKey('\u3164\u3164')).toBe('');
  });

  it('a look-alike author spelled with the new characters is refused as reviewer', () => {
    const authors = { sessionIds: ['ses_a'], agentIds: ['cleo-dev'] };
    for (const spoof of ['cle\u0585-dev', '\u1D04leo-dev', 'cleo\u3164-dev', 'cleo\u02BC-dev']) {
      expect(reviewerIsAuthor(authors, { sessionId: 'ses_b', agentId: spoof })).toBe(true);
    }
    expect(reviewerIsAuthor(authors, { sessionId: 'ses_b', agentId: 'agentmbx-dev' })).toBe(false);
  });

  it('the committed table is byte-for-byte the generator output for the vendored UTS #39 source (T14885 review nit)', async () => {
    // The metadata above is only a format check. Regenerate from the vendored confusables.txt
    // with the generator itself and compare, so a hand edit or a stale table fails here.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const vendored = readFileSync(path.join(here, 'fixtures/confusables-uts39.txt'));
    expect(createHash('sha256').update(vendored).digest('hex')).toBe(CONFUSABLES_SOURCE_SHA256);
    const generator = path.resolve(here, '../../../../../scripts/generate-confusables.mjs');
    const { renderConfusables } = (await import(pathToFileURL(generator).href)) as {
      renderConfusables: (raw: Buffer) => string;
    };
    // The generator emits the committed, formatted shape itself, so no formatter pass or scratch file.
    const committed = readFileSync(path.join(here, '../confusables.generated.ts'), 'utf8');
    expect(committed).toBe(renderConfusables(vendored));
  });

  it('the table is the generated UTS #39 data, not a hand-picked list', () => {
    expect(CONFUSABLES_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(CONFUSABLES_SOURCE_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(CONFUSABLES_DATA.split('\n').length).toBeGreaterThan(6000);
  });

  it('the generated table is typed as string, so its declaration does not repeat the 6,704 entries (Core Bundle Budget, T14885 review)', () => {
    // Without the annotation tsc writes the whole literal into the .d.ts with non-ASCII
    // characters escaped as \\uXXXX, which made the .d.ts 109 KB and put dist over 46 MB.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.join(here, '../confusables.generated.ts'), 'utf8');
    expect(source).toContain('export const CONFUSABLES_DATA: string =');
    const generator = readFileSync(
      path.resolve(here, '../../../../../scripts/generate-confusables.mjs'),
      'utf8',
    );
    expect(generator).toContain("'export const CONFUSABLES_DATA: string'");
    const dts = path.resolve(here, '../../../../dist/tasks/confusables.generated.d.ts');
    if (existsSync(dts)) {
      expect(readFileSync(dts, 'utf8')).toContain('CONFUSABLES_DATA: string;');
      expect(statSync(dts).size).toBeLessThan(5000);
    }
  });
});
