/**
 * T14625: the merge-commit gate checkout printed by `mergedGateVerifyCommand`
 * must give every workspace package its dependencies, not only the root's.
 *
 * A pnpm workspace whose package `a` depends on workspace package `b`: pnpm
 * links `b` into `packages/a/node_modules` only. The printed command runs with
 * a stub `cleo` on PATH (`run` executes its command, `verify` records whether
 * `b` resolves from `packages/a` and whether the tree is clean and equal to
 * the merge tree). A project without a pnpm lockfile keeps the root link.
 *
 * T14628: the command then removes the checkout with `git worktree remove`
 * (no `--force`) whether the gate passed or failed, keeps it and names its
 * path only when git refuses, and exits with the gate run's own status. Its
 * install artefacts (`.pnpm-store`, `node_modules`) never block removal, even
 * when the project does not ignore them, and INT or TERM still removes it.
 *
 * @task T14625
 * @task T14628
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { join } from 'node:path';
import { getCleoScratchRoot } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mergedGateVerifyCommand } from '../gate-runner.js';

let base: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

/** Commit everything in `root` and return the commit sha. */
function commitAll(root: string): string {
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['add', '-A']);
  git(root, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'merge']);
  return git(root, ['rev-parse', 'HEAD']);
}

/** What the stub `cleo verify` saw inside the checkout, and how the command ended. */
interface PrintedRun {
  resolves: string;
  dirty: string;
  tree: string;
  checkout: string;
  store: string;
  evidence: string;
  status: number | null;
  stderr: string;
}

/**
 * Write a stub `cleo` and return the environment that puts it on PATH: `run`
 * executes its command; `verify` reports whether `dep` resolves from
 * `pkgDir`, whether the checkout is clean, its tree hash and its path, then
 * runs `verifyTail` (its exit status is the gate run's). A global git config
 * of the host (its excludes file) never reaches the command.
 */
function stubCleo(pkgDir: string, dep: string, verifyTail: string): NodeJS.ProcessEnv {
  const bin = join(base, 'bin');
  write(
    join(bin, 'cleo'),
    [
      '#!/bin/sh',
      'if [ "$1" = run ]; then',
      '  while [ "$1" != -- ]; do shift; done; shift; exec "$@"',
      'fi',
      `resolves=$(cd ${pkgDir} && node -e "try{require.resolve('${dep}');process.stdout.write('yes')}catch{process.stdout.write('no')}")`,
      'dirty=$(git status --porcelain --untracked-files=no)',
      'tree=$(git rev-parse HEAD^{tree})',
      `printf '{"resolves":"%s","dirty":"%s","tree":"%s","checkout":"%s","store":"%s","evidence":"%s"}' "$resolves" "$dirty" "$tree" "$PWD" "$CLEO_PROJECT_ROOT" "$CLEO_EVIDENCE_GIT_ROOT" > ${JSON.stringify(report())}`,
      // T15068: keep the checkout's scratch record, which the cleanup removes.
      `cp "$PWD.json" ${JSON.stringify(join(base, 'record.json'))} 2>/dev/null || true`,
      verifyTail,
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'cleo'), 0o755);
  write(join(base, 'gitconfig'), '');
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TMPDIR: base,
    GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
  };
}

/** Where the stub `cleo verify` writes what it saw. */
function report(): string {
  return join(base, 'report.json');
}

function readReport(): Omit<PrintedRun, 'status' | 'stderr'> {
  return JSON.parse(readFileSync(report(), 'utf-8')) as Omit<PrintedRun, 'status' | 'stderr'>;
}

/** Run the printed command to its end with the stub `cleo` (see {@link stubCleo}). */
function runPrinted(
  root: string,
  merge: string,
  pkgDir: string,
  dep: string,
  verifyTail = 'exit 0',
  storeRoot = root,
): PrintedRun {
  const run = spawnSync('/bin/sh', ['-c', mergedGateVerifyCommand('T1', storeRoot, root, merge)], {
    env: stubCleo(pkgDir, dep, verifyTail),
    encoding: 'utf-8',
  });
  return { ...readReport(), status: run.status, stderr: run.stderr };
}

/**
 * Start the printed command under bash in its own process group, send the
 * whole group `signal` once the gate is running (as a terminal's Ctrl-C does),
 * and resolve when the group's shell exits. bash, like an interactive shell,
 * goes on after a child that handled SIGINT, so the command's own status shows.
 *
 * The same rule loses a SIGINT that arrives while the stub waits for a short
 * child that then ends normally (T16561), so the stub reports `ready` after
 * its last child and becomes the sleep itself. A command that ends before the
 * signal, or is still running long after it, rejects.
 */
function runPrintedSignalled(
  root: string,
  merge: string,
  signal: 'SIGINT' | 'SIGTERM',
): Promise<{ checkout: string; stderr: string }> {
  const ready = join(base, 'ready');
  const env = stubCleo('.', 'none', `: > ${JSON.stringify(ready)}; exec sleep 60`);
  const child = spawn(
    'bash',
    ['-c', `${mergedGateVerifyCommand('T1', root, root, merge)}; echo "status=$?" >&2`],
    { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((done, fail) => {
    let checkout: string | undefined;
    let late = false;
    const poll = setInterval(() => {
      if (!existsSync(ready) || !child.pid) return;
      clearInterval(poll);
      checkout = readReport().checkout;
      process.kill(-child.pid, signal);
    }, 50);
    const deadline = setTimeout(() => {
      late = true;
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    }, 30_000);
    const settle = (error?: Error): void => {
      clearInterval(poll);
      clearTimeout(deadline);
      if (checkout !== undefined && !late && !error) done({ checkout, stderr });
      else
        fail(
          error ??
            new Error(
              `the gate command ${late ? 'did not end in 30 s' : `ended before ${signal}`}: ${stderr}`,
            ),
        );
    };
    child.on('error', settle);
    child.on('close', () => settle());
  });
}

/** Wait until `path` is gone (a killed group's shell may exit before the cleanup ends). */
async function gone(path: string): Promise<boolean> {
  for (let i = 0; i < 100 && existsSync(path); i++) await new Promise((r) => setTimeout(r, 50));
  return !existsSync(path);
}

/** A pnpm workspace whose package `a` depends on workspace package `b`, committed. */
function pnpmWorkspace(gitignore: string | null): { root: string; merge: string } {
  const root = join(base, 'repo');
  write(join(root, 'package.json'), '{"name":"ws","private":true}\n');
  write(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  if (gitignore !== null) write(join(root, '.gitignore'), gitignore);
  write(
    join(root, 'packages/a/package.json'),
    '{"name":"a","version":"1.0.0","private":true,"dependencies":{"b":"workspace:*"}}\n',
  );
  write(
    join(root, 'packages/b/package.json'),
    '{"name":"b","version":"1.0.0","private":true,"main":"index.js"}\n',
  );
  write(join(root, 'packages/b/index.js'), 'module.exports = 1;\n');
  execFileSync('pnpm', ['install', '--lockfile-only'], { cwd: root, stdio: 'ignore' });
  const merge = commitAll(root);
  return { root, merge };
}

/** Paths of every worktree git still registers for `root`. */
function worktrees(root: string): string[] {
  return git(root, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

/** A one-commit repository with nothing to install. */
function plainRepo(): { root: string; merge: string } {
  const root = join(base, 'repo');
  write(join(root, 'package.json'), '{"name":"app","private":true}\n');
  return { root, merge: commitAll(root) };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'cleo-t14625-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('mergedGateVerifyCommand dependency layout (T14625)', () => {
  it('gives each workspace package its own node_modules and keeps the merge tree clean', () => {
    const { root, merge } = pnpmWorkspace('node_modules/\n.pnpm-store/\n');
    // The source checkout has deps installed: only its root node_modules could be linked.
    execFileSync('pnpm', ['install', '--offline'], { cwd: root, stdio: 'ignore' });

    const out = runPrinted(root, merge, 'packages/a', 'b');
    expect(out).toMatchObject({
      resolves: 'yes',
      dirty: '',
      tree: git(root, ['rev-parse', `${merge}^{tree}`]),
      store: root,
      evidence: out.checkout,
    });
    expect(out.evidence).not.toBe(root);
  }, 60_000);

  it('pins CLEO_PROJECT_ROOT to the store and CLEO_EVIDENCE_GIT_ROOT to the temp merge checkout (T15244)', () => {
    const { root, merge } = plainRepo();
    const storeRoot = join(base, "hub store 'quoted'");
    mkdirSync(storeRoot, { recursive: true });

    const out = runPrinted(root, merge, '.', 'none', 'exit 0', storeRoot);
    expect(out.status, out.stderr).toBe(0);
    expect(out.store).toBe(storeRoot);
    expect(out.evidence).toBe(out.checkout);
    expect(out.evidence).not.toBe(root);
    expect(out.evidence).not.toBe(storeRoot);
  });

  it('links the root node_modules for a project without pnpm-lock.yaml (npm, Yarn, Bun)', () => {
    const root = join(base, 'repo');
    write(
      join(root, 'package.json'),
      '{"name":"app","private":true,"dependencies":{"dep":"1.0.0"}}\n',
    );
    write(join(root, '.gitignore'), 'node_modules/\n');
    write(join(root, 'index.js'), 'module.exports = 0;\n');
    const merge = commitAll(root);
    // Installed by another manager into the source checkout's root only.
    write(join(root, 'node_modules/dep/package.json'), '{"name":"dep","version":"1.0.0"}\n');
    write(join(root, 'node_modules/dep/index.js'), 'module.exports = 1;\n');

    expect(runPrinted(root, merge, '.', 'dep')).toMatchObject({
      resolves: 'yes',
      dirty: '',
      tree: git(root, ['rev-parse', `${merge}^{tree}`]),
    });
  });
});

describe('mergedGateVerifyCommand checkout removal (T14628)', () => {
  it.each([
    ['passed', 'exit 0', 0],
    ['failed', 'exit 3', 3],
    ['deferred (75)', 'exit 75', 75],
  ])('removes the checkout after a %s gate run and exits with its status', (_, tail, status) => {
    const { root, merge } = plainRepo();
    const run = runPrinted(root, merge, '.', 'none', tail);
    expect(run.status).toBe(status);
    expect(run.tree).toBe(git(root, ['rev-parse', `${merge}^{tree}`]));
    expect(existsSync(run.checkout)).toBe(false);
    // T15068: the checkout was a registered scratch dir, and its record went with it.
    expect(run.checkout.startsWith(getCleoScratchRoot())).toBe(true);
    expect(existsSync(`${run.checkout}.json`)).toBe(false);
    expect(worktrees(root)).toHaveLength(1);
    expect(run.stderr).not.toContain('kept the gate checkout');
  });

  it('records the running shell and its start time as the checkout owner (T15068)', async () => {
    const { root, merge } = plainRepo();
    const child = spawn('/bin/sh', ['-c', mergedGateVerifyCommand('T1', root, root, merge)], {
      env: stubCleo('.', 'none', 'exit 0'),
      stdio: 'ignore',
    });
    const status = await new Promise<number | null>((done) => child.on('close', done));
    expect(status).toBe(0);
    const record = JSON.parse(readFileSync(join(base, 'record.json'), 'utf-8')) as {
      owner: string;
      purpose: string;
      pid: number;
      pidStart: string | null;
    };
    expect(record).toMatchObject({ owner: 'tasks/gate-runner', purpose: 'gate-checkout' });
    // The shell's own pid ($$), so a sweep can tell when the owner is gone.
    expect(record.pid).toBe(child.pid);
    expect(record.pidStart).toMatch(/\d{4}$/);
  });

  it('unlinks the root node_modules link it made, so removal is not refused', () => {
    const { root, merge } = plainRepo();
    write(join(root, 'node_modules/dep/package.json'), '{"name":"dep","version":"1.0.0"}\n');
    write(join(root, 'node_modules/dep/index.js'), 'module.exports = 1;\n');
    const run = runPrinted(root, merge, '.', 'dep');
    expect(run).toMatchObject({ resolves: 'yes', status: 0 });
    expect(existsSync(run.checkout)).toBe(false);
    expect(existsSync(join(root, 'node_modules/dep/package.json'))).toBe(true);
  });

  it.each([
    ['passed', 'exit 0', 0],
    ['failed', 'exit 3', 3],
  ])('keeps a checkout git refuses to remove after a %s run and prints its path', (_, tail, status) => {
    const { root, merge } = plainRepo();
    const run = runPrinted(root, merge, '.', 'none', `echo kept > untracked.txt; ${tail}`);
    expect(run.status).toBe(status);
    expect(existsSync(join(run.checkout, 'untracked.txt'))).toBe(true);
    expect(run.stderr).toContain(`cleo: kept the gate checkout ${run.checkout}`);
    expect(worktrees(root)).toHaveLength(2);
  });

  it('removes the pnpm store and node_modules it installed when the project ignores neither', () => {
    // No .gitignore and a fresh .git/info/exclude: nothing ignores .pnpm-store or node_modules.
    const { root, merge } = pnpmWorkspace(null);
    const run = runPrinted(root, merge, 'packages/a', 'b');
    expect(run).toMatchObject({ resolves: 'yes', dirty: '', status: 0 });
    expect(run.stderr).not.toContain('kept the gate checkout');
    expect(existsSync(run.checkout)).toBe(false);
    expect(worktrees(root)).toHaveLength(1);
  }, 60_000);

  it('removes the checkout and exits 130 when interrupted mid-gate', async () => {
    const { root, merge } = plainRepo();
    const run = await runPrintedSignalled(root, merge, 'SIGINT');
    expect(run.stderr).toContain('status=130');
    expect(await gone(run.checkout)).toBe(true);
    expect(worktrees(root)).toHaveLength(1);
  }, 60_000);

  it('removes the checkout when terminated mid-gate', async () => {
    const { root, merge } = plainRepo();
    const run = await runPrintedSignalled(root, merge, 'SIGTERM');
    expect(await gone(run.checkout)).toBe(true);
    expect(worktrees(root)).toHaveLength(1);
  }, 60_000);
});
