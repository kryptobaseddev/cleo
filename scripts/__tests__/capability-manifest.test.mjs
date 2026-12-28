/** @task T15399 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractFromFile } from '../../packages/cleo/scripts/generate-command-manifest.mjs';
import {
  checkCapabilities,
  evaluateCapabilities,
  fromGit,
  pack,
  parseManifestArgs,
  resolveBaseline,
  treeEntries,
} from '../capability-manifest.mjs';

const before = new Set(['cli:resume', 'cli:briefing']);
const after = new Set(['cli:briefing']);
const record = { task: 'T15399', reason: 'Consolidated entry route', successor: 'cli:briefing' };
const retiring = (value) => pack(before, { 'cli:resume': value });

const SNAPSHOT_PATH = 'scripts/bench/capabilities.json';
const BASE_IDS = new Set([
  'cli:briefing',
  'cli:resume',
  'flag:resume --full',
  'parameter:query session.resume id',
  'export:. TaskRecord',
]);

const tempDirs = [];

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-cap-manifest-'));
  tempDirs.push(dir);
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const writeSnapshot = (manifest) => {
    mkdirSync(join(dir, 'scripts/bench'), { recursive: true });
    writeFileSync(join(dir, SNAPSHOT_PATH), JSON.stringify(manifest, null, 2) + '\n');
  };
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'pre-manifest repo\n');
  const preManifestSha = commit('chore: initial commit before capability manifest');
  return { dir, git, writeSnapshot, commit, preManifestSha };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('capability inventory', () => {
  it('attributes a lazy handler only to the command that imports it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cleo-lazy-command-'));
    tempDirs.push(dir);
    const commands = join(dir, 'src/cli/commands');
    mkdirSync(commands, { recursive: true });
    writeFileSync(
      join(commands, 'rot.ts'),
      "export const rotCommand = defineCommand({ run: () => dispatchRaw('query', 'docs', 'rot') });",
    );
    const file = join(commands, 'docs.ts');
    writeFileSync(
      file,
      `export const otherCommand = defineCommand({ meta: { name: 'other' } });
export const docsCommand = defineCommand({
  meta: { name: 'docs' },
  subCommands: { rot: async () => (await import('./rot.js')).rotCommand },
});`,
    );
    expect(extractFromFile(file)).toMatchObject([
      { name: 'other', dispatches: [] },
      { name: 'docs', dispatches: ['docs.rot'] },
    ]);
  });

  it('distinguishes a committed snapshot from an unresolved base', () => {
    expect(fromGit('HEAD')).toMatchObject({ version: 1, entries: { cli: expect.any(Array) } });
    expect(() => fromGit('refs/heads/__missing_capability_fixture__')).toThrow();
  });

  it('defaults to checking and only writes on request', () => {
    expect(parseManifestArgs([])).toEqual({});
    expect(
      parseManifestArgs(['--base', 'HEAD', '--target', 'origin/main', '--json', '--write']),
    ).toEqual({
      base: 'HEAD',
      target: 'origin/main',
      json: true,
      write: true,
    });
    for (const args of [
      ['--base'],
      ['--base='],
      ['--base', '--write'],
      ['--target'],
      ['--target='],
      ['--target', '--write'],
      ['--writ'],
      ['HEAD'],
    ]) {
      expect(() => parseManifestArgs(args)).toThrow();
    }
  });

  it('preserves command scope, aliases, named positionals, gateway and exposure boundaries', () => {
    const ids = new Set();
    treeEntries(
      {
        cli: [
          {
            path: 'session resume',
            args: [
              { name: 'id', type: 'positional' },
              { name: 'mbx', type: 'boolean', alias: ['m', 'mail'] },
            ],
          },
        ],
        operations: ['query', 'mutate'].map((gateway) => ({
          key: 'session.resume',
          gateway,
          params: [{ name: 'id' }],
          cli: ['session'],
          mcpTool: 'cleo_session_resume',
          mcpRemote: true,
          mcpApprovalRequired: true,
        })),
      },
      (facet, name) => ids.add(facet + ':' + name),
    );
    expect(pack(ids).entries).toEqual({
      cli: ['session resume'],
      positional: ['session resume id'],
      flag: [
        'session resume --id',
        'session resume --mail',
        'session resume --mbx',
        'session resume --no-mbx',
        'session resume -m',
      ],
      operation: ['mutate session.resume', 'query session.resume'],
      parameter: ['mutate session.resume id', 'query session.resume id'],
      dispatch: ['session mutate session.resume', 'session query session.resume'],
      mcp: [
        'cleo_session_resume mutate session.resume',
        'cleo_session_resume query session.resume',
      ],
      remote: ['cleo_session_resume'],
      approval: ['cleo_session_resume'],
    });
  });

  it('catches the loss of a real identity in every pinned facet', () => {
    const { entries } = JSON.parse(
      readFileSync(new URL('../bench/capabilities.json', import.meta.url)),
    );
    const sample = new Set(Object.entries(entries).map(([key, names]) => key + ':' + names[0]));
    expect(sample.size).toBeGreaterThan(0);
    for (const id of sample) {
      const missing = new Set(sample);
      missing.delete(id);
      expect(() => checkCapabilities(missing, pack(sample))).toThrow('Missing ' + id);
    }
  });

  it('keeps additions nonblocking, sorted and pinnable', () => {
    expect(checkCapabilities(before, pack(after), pack(after))).toEqual(['cli:resume']);
    expect(JSON.stringify(pack(before))).toBe(JSON.stringify(pack(new Set([...before].reverse()))));
  });

  it('refuses to erase an entry even if a PR rewrites the snapshot', () => {
    expect(() => checkCapabilities(after, pack(after), pack(before))).toThrow(
      'Baseline erased cli:resume',
    );
  });

  it('allows a documented move to a live successor and keeps the original identity', () => {
    expect(checkCapabilities(after, retiring(record), pack(before))).toEqual([]);
    expect(checkCapabilities(after, retiring(record), retiring(record))).toEqual([]);
  });

  it.each([
    null,
    { task: 'T0' },
    { task: ['T12'] },
    { reason: ' ' },
    { successor: '' },
    { successor: 'cli:resume' },
    { successor: 'cli:missing' },
  ])('rejects an invalid retirement %j', (override) => {
    expect(() =>
      checkCapabilities(after, retiring(override && { ...record, ...override })),
    ).toThrow();
  });
  it('rejects an unknown retirement, a stale record and a cycle', () => {
    expect(() => checkCapabilities(before, pack(before, { 'cli:typo': record }))).toThrow(
      'Unknown',
    );
    expect(() => checkCapabilities(before, retiring(record))).toThrow('still live');
    expect(() =>
      checkCapabilities(
        new Set(),
        pack(before, {
          'cli:resume': record,
          'cli:briefing': { ...record, successor: 'cli:resume' },
        }),
      ),
    ).toThrow('No live successor');
  });

  it.each([
    {},
    pack([]),
    { ...pack(before), version: 2 },
    { ...pack(before), entries: { cli: ['resume', 'resume'] } },
  ])('refuses malformed snapshots %j', (manifest) => {
    expect(() => checkCapabilities(before, manifest)).toThrow();
  });
});

describe('capability retirement gate against pre-manifest and normal bases (T15413)', () => {
  it('passes a PR whose base predates the manifest when nothing is retired and names the merge-base manifest', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();
    expect(fromGit(preManifestSha, dir)).toBeNull();

    // Branch a PR from the pre-manifest base before main adds capabilities.json.
    git('checkout', '-b', 'pr-old');
    writeFileSync(join(dir, 'pr-feature.txt'), 'new cli flag\n');
    commit('feat: PR work branched before manifest');

    // Main later lands the initial capability manifest (like #3386).
    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const manifestSha = commit('ci: add initial capability manifest');

    // Simulate GitHub Actions PR merge commit: HEAD merges main into the old PR branch.
    git('checkout', 'pr-old');
    git('merge', '--no-ff', 'main', '-m', 'Merge main into pr-old');

    // PR adds new capabilities and retires nothing: previously threw
    // "Initial snapshot incomplete. Regenerate with --write".
    const live = new Set([...BASE_IDS, 'cli:new-verb', 'flag:new-verb --dry-run']);
    const result = evaluateCapabilities({
      live,
      baseRef: preManifestSha,
      targetRef: 'main',
      repoRoot: dir,
    });

    expect(result.additions).toEqual(['cli:new-verb', 'flag:new-verb --dry-run']);
    expect(result.baseline.source).toBe('merge-base');
    expect(result.baseline.sha).toBe(manifestSha);
    expect(result.baseline.message).toContain(`No base manifest at ${preManifestSha.slice(0, 7)}`);
    expect(result.baseline.message).toContain(
      `merge-base ${manifestSha.slice(0, 7)} (main):${SNAPSHOT_PATH}`,
    );
  });

  it('falls back to the target branch manifest when neither base nor merge-base has one, never failing on absent files', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    // Old PR branch never merged main; workspace itself has no capabilities.json.
    git('checkout', '-b', 'pr-unmerged');
    writeFileSync(join(dir, 'pr-only.txt'), 'unmerged change\n');
    commit('feat: unmerged branch predating manifest');

    // Main has the capability manifest.
    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const mainSha = commit('ci: add capability manifest on main');

    git('checkout', 'pr-unmerged');
    const live = new Set([...BASE_IDS, 'cli:added-on-old-pr']);
    const result = evaluateCapabilities({
      live,
      baseRef: preManifestSha,
      targetRef: 'main',
      repoRoot: dir,
    });

    expect(result.additions).toEqual(['cli:added-on-old-pr']);
    expect(result.baseline.source).toBe('target');
    expect(result.baseline.sha).toBe(mainSha);
    expect(result.baseline.message).toContain(`No base manifest at ${preManifestSha.slice(0, 7)}`);
    expect(result.baseline.message).toContain(
      `target manifest main (${mainSha.slice(0, 7)}):${SNAPSHOT_PATH}`,
    );
  });

  it('prefers the merge-base manifest over a newer target branch manifest', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    git('checkout', '-b', 'pr-old');
    writeFileSync(join(dir, 'pr.txt'), 'pr\n');
    commit('feat: old PR');

    // Main adds initial manifest (C1), PR merges C1, then main advances to C2 with extra pinned IDs.
    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const c1 = commit('ci: manifest v1');

    git('checkout', 'pr-old');
    git('merge', '--no-ff', 'main', '-m', 'Merge manifest v1');

    git('checkout', 'main');
    writeSnapshot(pack(new Set([...BASE_IDS, 'cli:later-on-main'])));
    commit('feat: later addition pinned on main');

    git('checkout', 'pr-old');
    const result = evaluateCapabilities({
      live: new Set([...BASE_IDS, 'cli:pr-addition']),
      baseRef: preManifestSha,
      targetRef: 'main',
      repoRoot: dir,
    });

    expect(result.additions).toEqual(['cli:pr-addition']);
    expect(result.baseline.source).toBe('merge-base');
    expect(result.baseline.sha).toBe(c1);
    expect(result.baseline.message).toContain(c1.slice(0, 7));
  });

  it.each([
    ['CLI flag', 'flag:resume --full'],
    ['CLI verb', 'cli:resume'],
    ['output/contract field', 'export:. TaskRecord'],
    ['operation parameter', 'parameter:query session.resume id'],
  ])('still fails on a real retirement (%s) from both a pre-manifest base and a normal base', (_kind, retiredId) => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    git('checkout', '-b', 'pr-retiring');
    writeFileSync(join(dir, 'change.txt'), 'retiring change\n');
    commit('feat: pre-manifest branch');

    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const manifestSha = commit('ci: add manifest');

    git('checkout', 'pr-retiring');
    git('merge', '--no-ff', 'main', '-m', 'Merge main into pr-retiring');

    const liveMissing = new Set(BASE_IDS);
    liveMissing.delete(retiredId);

    // From a pre-manifest base (falls back to merge-base manifest):
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: preManifestSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `No base manifest at ${preManifestSha.slice(0, 7)}.*merge-base ${manifestSha.slice(0, 7)}.*Missing ${retiredId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        's',
      ),
    );

    // From a normal base that has the manifest:
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: manifestSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `Compared against base manifest ${manifestSha.slice(0, 7)}:${SNAPSHOT_PATH}.*Missing ${retiredId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        's',
      ),
    );

    // Even if the PR also erases the retired entry from the workspace snapshot:
    writeSnapshot(pack(liveMissing));
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: preManifestSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `merge-base ${manifestSha.slice(0, 7)}.*Baseline erased ${retiredId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        's',
      ),
    );
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: manifestSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `base manifest ${manifestSha.slice(0, 7)}:${SNAPSHOT_PATH}.*Baseline erased ${retiredId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        's',
      ),
    );
  });

  it('still fails on a real retirement when falling back to the target branch with no workspace manifest', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    git('checkout', '-b', 'pr-unmerged-retiring');
    writeFileSync(join(dir, 'pr.txt'), 'change\n');
    commit('feat: unmerged branch');

    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const mainSha = commit('ci: add manifest on main');

    git('checkout', 'pr-unmerged-retiring');
    const liveMissing = new Set(BASE_IDS);
    liveMissing.delete('flag:resume --full');

    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: preManifestSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `No base manifest at ${preManifestSha.slice(0, 7)}.*target manifest main \\(${mainSha.slice(0, 7)}\\):${SNAPSHOT_PATH}.*Missing flag:resume --full`,
        's',
      ),
    );
  });

  it('passes a normal base when nothing is retired and names the base manifest', () => {
    const { dir, writeSnapshot, commit } = createTempRepo();
    writeSnapshot(pack(BASE_IDS));
    const baseSha = commit('ci: pin baseline');

    const result = evaluateCapabilities({
      live: new Set([...BASE_IDS, 'cli:new-cmd']),
      baseRef: baseSha,
      targetRef: 'main',
      repoRoot: dir,
    });

    expect(result.additions).toEqual(['cli:new-cmd']);
    expect(result.baseline.source).toBe('base');
    expect(result.baseline.message).toBe(
      `Compared against base manifest ${baseSha.slice(0, 7)}:${SNAPSHOT_PATH}`,
    );
  });

  it('fails closed when no baseline exists unless provably the first-ever manifest commit, and uses GITHUB_BASE_REF when --target is omitted', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    // No manifest in base, target, or workspace: must fail (not first-ever manifest commit).
    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: preManifestSha,
        repoRoot: dir,
        env: {},
      }),
    ).toThrow(/No baseline capability manifest found/);

    // First-ever manifest commit (added in workspace, no ancestor has it): allowed and validated.
    writeSnapshot(pack(BASE_IDS));
    const initialPass = evaluateCapabilities({
      live: new Set([...BASE_IDS, 'cli:extra']),
      baseRef: preManifestSha,
      repoRoot: dir,
      env: {},
    });
    expect(initialPass.baseline.source).toBe('initial');
    expect(initialPass.baseline.message).toContain(`initial manifest ${SNAPSHOT_PATH}`);

    // Even on the first-ever manifest commit, a missing pinned identity still fails.
    const initialMissing = new Set(BASE_IDS);
    initialMissing.delete('cli:resume');
    expect(() =>
      evaluateCapabilities({
        live: initialMissing,
        baseRef: preManifestSha,
        repoRoot: dir,
        env: {},
      }),
    ).toThrow(/initial manifest scripts\/bench\/capabilities\.json.*Missing cli:resume/s);

    // GITHUB_BASE_REF resolution when --target is omitted:
    git('checkout', '-b', 'release/next');
    const releaseSha = commit('ci: add manifest on release/next');
    git('checkout', preManifestSha);
    const resolved = resolveBaseline({
      baseRef: preManifestSha,
      repoRoot: dir,
      env: { GITHUB_BASE_REF: 'release/next' },
    });
    expect(resolved.source).toBe('target');
    expect(resolved.sha).toBe(releaseSha);
    expect(resolved.message).toContain(`release/next (${releaseSha.slice(0, 7)}):${SNAPSHOT_PATH}`);
  });
});

describe('review bypass regressions (bypasses that passed on 88335f1 are closed)', () => {
  it('bypass 1: rejects retirement + workspace edit when --base is omitted and --target is passed', () => {
    const { dir, git, writeSnapshot, commit } = createTempRepo();
    writeSnapshot(pack(BASE_IDS));
    const mainSha = commit('ci: add baseline manifest on main');

    git('checkout', '-b', 'pr-no-base');
    const liveMissing = new Set(BASE_IDS);
    liveMissing.delete('flag:resume --full');
    // PR retires flag:resume --full AND edits workspace capabilities.json to hide it.
    writeSnapshot(pack(liveMissing));

    // Matches ci.yml when BASE_SHA is empty/all-zeros (`--target "$TARGET_REF"` without `--base`).
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `merge-base ${mainSha.slice(0, 7)} \\(main\\):${SNAPSHOT_PATH}.*Baseline erased flag:resume --full`,
        's',
      ),
    );

    // Also fails when both --base and --target are omitted (never self-compares workspace).
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        repoRoot: dir,
        env: {},
      }),
    ).toThrow(/Baseline erased flag:resume --full/);
  });

  it('bypass 2a: keeps origin/main (and main) as fallback target for stacked PRs with pre-manifest --target', () => {
    const { dir, git, writeSnapshot, commit, preManifestSha } = createTempRepo();

    // Stacked PR base branched before capabilities.json existed.
    git('checkout', '-b', 'stack-base');
    writeFileSync(join(dir, 'stack.txt'), 'stack base\n');
    commit('feat: stack base predating manifest');

    // Main (and origin/main) later lands capabilities.json.
    git('checkout', 'main');
    writeSnapshot(pack(BASE_IDS));
    const mainSha = commit('ci: add manifest on main');
    git('update-ref', 'refs/remotes/origin/main', mainSha);

    // Stacked PR branched from stack-base and merged main (or edited workspace capabilities.json).
    git('checkout', '-b', 'pr-stacked', 'stack-base');
    git('merge', '--no-ff', 'main', '-m', 'Merge main into pr-stacked');

    // Non-retiring stacked PR passes via origin/main fallback and names it.
    const passing = evaluateCapabilities({
      live: new Set([...BASE_IDS, 'cli:stacked-new']),
      baseRef: preManifestSha,
      targetRef: 'stack-base',
      repoRoot: dir,
    });
    expect(passing.baseline.source).toBe('merge-base');
    expect(passing.baseline.ref).toBe('origin/main');
    expect(passing.baseline.message).toContain(
      `merge-base ${mainSha.slice(0, 7)} (origin/main):${SNAPSHOT_PATH}`,
    );

    // Stacked PR retiring a capability and editing workspace snapshot MUST FAIL.
    const liveMissing = new Set(BASE_IDS);
    liveMissing.delete('cli:resume');
    writeSnapshot(pack(liveMissing));
    expect(() =>
      evaluateCapabilities({
        live: liveMissing,
        baseRef: preManifestSha,
        targetRef: 'stack-base',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `merge-base ${mainSha.slice(0, 7)} \\(origin/main\\):${SNAPSHOT_PATH}.*Baseline erased cli:resume`,
        's',
      ),
    );
  });

  it('bypass 2b: fails hard on an unresolved --target or --base instead of falling through', () => {
    const { dir, writeSnapshot, commit, preManifestSha } = createTempRepo();
    writeSnapshot(pack(BASE_IDS));
    commit('ci: add manifest');

    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: preManifestSha,
        targetRef: 'refs/heads/__nonexistent_target__',
        repoRoot: dir,
      }),
    ).toThrow(/Invalid --target ref "refs\/heads\/__nonexistent_target__"/);

    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        targetRef: 'refs/heads/__nonexistent_target__',
        repoRoot: dir,
      }),
    ).toThrow(/Invalid --target ref "refs\/heads\/__nonexistent_target__"/);

    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: 'refs/heads/__nonexistent_base__',
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(/Invalid --base ref "refs\/heads\/__nonexistent_base__"/);
  });

  it('bypass 3: fails when a PR deletes or empties workspace capabilities.json while a baseline defines it', () => {
    const { dir, git, writeSnapshot, commit } = createTempRepo();
    writeSnapshot(pack(BASE_IDS));
    const baseSha = commit('ci: pin manifest on main');

    git('checkout', '-b', 'pr-deletes-manifest');
    rmSync(join(dir, SNAPSHOT_PATH));

    // Normal base: deleting capabilities.json must fail even if live still has all IDs.
    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: baseSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(`base manifest ${baseSha.slice(0, 7)}:${SNAPSHOT_PATH}.*missing or deleted`, 's'),
    );

    // Emptying capabilities.json to 0 bytes must also fail.
    writeFileSync(join(dir, SNAPSHOT_PATH), '');
    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: baseSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(`base manifest ${baseSha.slice(0, 7)}:${SNAPSHOT_PATH}.*empty or invalid`, 's'),
    );

    // Emptying capabilities.json to an empty object must also fail.
    writeFileSync(join(dir, SNAPSHOT_PATH), '{}');
    expect(() =>
      evaluateCapabilities({
        live: BASE_IDS,
        baseRef: baseSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(
      new RegExp(
        `base manifest ${baseSha.slice(0, 7)}:${SNAPSHOT_PATH}.*Invalid capability manifest`,
        's',
      ),
    );
  });

  it('rejects re-adding a manifest after an ancestor previously deleted it (not first-ever)', () => {
    const { dir, writeSnapshot, commit } = createTempRepo();
    writeSnapshot(pack(BASE_IDS));
    commit('ci: add manifest originally');
    rmSync(join(dir, SNAPSHOT_PATH));
    const afterDeleteSha = commit('chore: mistakenly deleted manifest');

    // Workspace re-creates a smaller manifest, trying to pose as the first-ever manifest commit.
    const smaller = new Set(['cli:briefing']);
    writeSnapshot(pack(smaller));
    expect(() =>
      evaluateCapabilities({
        live: smaller,
        baseRef: afterDeleteSha,
        targetRef: 'main',
        repoRoot: dir,
      }),
    ).toThrow(/No baseline capability manifest found/);
  });
});
