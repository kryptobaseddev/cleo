/**
 * A leftover release/v<version> branch no longer fails the version PR job of a
 * published release, and never costs a person's commit (T16270). Real git
 * repositories; `gh` is a stand-in that records its calls.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve(fileURLToPath(import.meta.url), '../../open-version-pr.sh');
const BOT = 'actions@github.com';
const PERSON = 'person@example.com';
const BRANCH = 'release/v1.2.3';

let root;
let origin;
let work;
let env;

/** Run git in `cwd` with the fixture's own config only. */
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

/** Push a leftover branch with one commit per author; returns its tip. */
function leftover(...authors) {
  const dir = join(root, 'leftover');
  git(root, 'clone', '-q', origin, dir);
  git(dir, 'checkout', '-q', '-b', BRANCH);
  authors.forEach((email, i) => {
    writeFileSync(join(dir, 'CHANGELOG.md'), `old ${i}\n`);
    git(dir, '-c', `user.email=${email}`, '-c', 'user.name=x', 'commit', '-qam', `c${i}`);
  });
  git(dir, 'push', '-q', 'origin', BRANCH);
  writeFileSync(join(root, 'authors'), authors.map((a) => `${a}\n`).join(''));
  return git(dir, 'rev-parse', 'HEAD');
}

const run = () => {
  const r = spawnSync('bash', [SCRIPT], { cwd: work, env, encoding: 'utf8', timeout: 30_000 });
  const calls = existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8') : '';
  return { status: r.status, out: r.stdout + r.stderr, calls };
};
const tip = () => git(origin, 'rev-parse', BRANCH);
const content = () => git(origin, 'show', `${BRANCH}:CHANGELOG.md`);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'open-version-pr-'));
  origin = join(root, 'origin.git');
  work = join(root, 'work');
  mkdirSync(join(root, 'bin'));
  writeFileSync(
    join(root, 'bin/gh'),
    `#!/usr/bin/env bash
echo "$*" >> "${root}/calls"
case "$1 $2" in
  "api "*) cat "${root}/authors" ;;
  "pr list") cat "${root}/open-pr" 2>/dev/null || true ;;
esac
`,
  );
  chmodSync(join(root, 'bin/gh'), 0o755);
  env = {
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    VERSION: '1.2.3',
    GITHUB_REPOSITORY: 'o/r',
  };
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-B', 'main');
  writeFileSync(join(work, 'CHANGELOG.md'), 'start\n');
  git(work, 'add', '.');
  git(work, '-c', `user.email=${PERSON}`, '-c', 'user.name=x', 'commit', '-qm', 'start');
  git(work, 'push', '-q', 'origin', 'main');
  writeFileSync(join(work, 'CHANGELOG.md'), 'v1.2.3\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('open-version-pr.sh (T16270)', () => {
  it('pushes the branch, opens the PR and dispatches its checks', () => {
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(content()).toBe('v1.2.3');
    expect(r.calls).toContain(`pr create --base main --head ${BRANCH}`);
    expect(r.calls).toContain(`pr merge ${BRANCH} --auto --merge`);
    expect(r.calls).toContain(`workflow run ci.yml --ref ${BRANCH}`);
  });

  it('reuses a branch with the same content, and its open PR', () => {
    expect(run().status).toBe(0);
    const first = tip();
    rmSync(join(root, 'calls'));
    writeFileSync(join(root, 'open-pr'), '7\n');
    git(work, 'checkout', '-q', 'main');
    git(work, 'branch', '-qD', BRANCH);
    writeFileSync(join(work, 'CHANGELOG.md'), 'v1.2.3\n');
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(tip()).toBe(first);
    expect(r.calls).not.toContain('pr create');
    expect(r.calls).toContain('pr merge');
  });

  it('replaces a branch only the bot committed to', () => {
    leftover(BOT);
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(content()).toBe('v1.2.3');
  });

  it("replaces a bot branch on a person's commit when a pull request keeps it (v2026.12.20)", () => {
    const old = leftover(PERSON, BOT);
    git(origin, 'update-ref', 'refs/pull/9/head', old);
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('refs/pull/9/head');
    expect(content()).toBe('v1.2.3');
  });

  it('replaces a branch main already holds', () => {
    leftover();
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(content()).toBe('v1.2.3');
  });

  it.each([
    ["ends in a person's commit", [BOT, PERSON], true],
    ["holds a person's commit nothing else keeps", [PERSON, BOT], false],
  ])('leaves a branch alone that %s, and names the fix', (_name, authors, kept) => {
    const old = leftover(...authors);
    if (kept) git(origin, 'update-ref', 'refs/pull/9/head', old);
    const r = run();
    expect(r.status).toBe(1);
    expect(r.out).toContain(`git push origin :refs/heads/${BRANCH}`);
    expect(tip()).toBe(old);
    expect(r.calls).not.toContain('pr create');
  });
});
