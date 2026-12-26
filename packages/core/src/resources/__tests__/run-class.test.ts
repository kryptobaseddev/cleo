/**
 * The dependency-free command recognizer (T12979; #1777 round 3 add-ons for
 * the T12983 hook): only the command word counts; --version/--help and
 * watch/dev/serve modes are never heavy.
 *
 * @task T12979
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  commandTarget,
  gitHookFor,
  isPausable,
  isWatchCommand,
  isWholeSuiteTestRun,
  looksHeavy,
  namedTestFileCount,
  nativeLightToolOf,
  nodeScriptOf,
  packageManagerOfScript,
  parseGitInvocation,
  RUN_CLASS_ALIASES,
  resolveRunClass,
  runFootprint,
  testPauseExemption,
  unwrapShellCommand,
} from '../run-class.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-run-class-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a package manager run through node by path is that package manager (T14090)', () => {
  const corepack = '/Users/u/.cache/node/corepack/v1/pnpm/10.34.5/bin/pnpm.cjs';

  it('names the package manager of its entrypoint script, and nothing else', () => {
    expect(packageManagerOfScript(corepack)).toBe('pnpm');
    expect(packageManagerOfScript('/opt/pnpm/dist/pnpm.js')).toBe('pnpm');
    expect(packageManagerOfScript('/usr/lib/node_modules/npm/bin/npm-cli.js')).toBe('npm');
    expect(packageManagerOfScript('/x/yarn/bin/yarn.js')).toBe('yarn');
    expect(packageManagerOfScript('.yarn/releases/yarn-4.5.0.cjs')).toBe('yarn');
    expect(packageManagerOfScript('scripts/gen.mjs')).toBeNull();
  });

  it('commandTarget reads node <pnpm.cjs> install as pnpm install, node flags and wrappers included', () => {
    const bare = commandTarget(['pnpm', 'install', '--frozen-lockfile']);
    expect(
      commandTarget(['/opt/homebrew/bin/node', corepack, 'install', '--frozen-lockfile']),
    ).toEqual(bare);
    expect(
      commandTarget([
        'env',
        'CI=1',
        'node',
        '--no-warnings',
        corepack,
        'install',
        '--frozen-lockfile',
      ]),
    ).toEqual(bare);
    expect(commandTarget(['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'ci'])).toEqual(
      commandTarget(['npm', 'ci']),
    );
  });

  it('is never a plain light node script; an ordinary node script still is', () => {
    expect(nodeScriptOf(['node', corepack, 'install'])).toBeNull();
    expect(nodeScriptOf(['node', '/x/npm-cli.js', 'ci'])).toBeNull();
    expect(nodeScriptOf(['node', 'scripts/gen.mjs'])).toBe('scripts/gen.mjs');
    expect(runFootprint(['node', corepack, 'install', '--frozen-lockfile'])).toEqual(
      runFootprint(['pnpm', 'install', '--frozen-lockfile']),
    );
  });
});

describe('commandTarget', () => {
  it('finds the tool past env, nice and NAME=value prefixes', () => {
    expect(commandTarget(['env', 'CI=1', 'NODE_OPTIONS=x', 'tsc', '-b']).tool).toBe('tsc');
    expect(commandTarget(['nice', '-n', '10', 'vitest', 'run']).tool).toBe('vitest');
    expect(commandTarget(['FOO=bar', './node_modules/.bin/jest']).tool).toBe('jest');
  });

  it('resolves package-manager scripts and exec targets', () => {
    expect(commandTarget(['pnpm', '--filter', 'x', 'run', 'test:unit'])).toMatchObject({
      script: 'test:unit',
      scoped: true,
    });
    expect(commandTarget(['npx', '-y', 'vitest', 'run']).tool).toBe('vitest');
    expect(commandTarget(['pnpm', 'exec', 'tsc', '--noEmit']).tool).toBe('tsc');
    expect(commandTarget(['pnpm', 'dlx', 'eslint', '.']).tool).toBe('eslint');
    expect(commandTarget(['yarn', 'workspaces', 'foreach', '-A', 'run', 'build'])).toMatchObject({
      script: 'build',
      recursive: true,
    });
    expect(commandTarget(['pnpm', '-w', 'build']).script).toBe('build'); // pnpm -w is boolean
    expect(commandTarget(['npm', '-w', 'pkg', 'run', 'build']).script).toBe('build'); // npm -w takes a value
  });
});

describe('looksHeavy: only the command word counts', () => {
  it('flags real heavy commands', () => {
    for (const argv of [
      ['npx', 'vitest', 'run'],
      ['pnpm', 'vitest', 'run', 'a.test.ts'],
      ['tsc', '--noEmit'],
      ['pnpm', 'exec', 'tsc', '-b'],
      ['eslint', '.'],
      ['pnpm', 'install'],
      ['npm', 'ci'],
      ['npm', 't'],
      ['pnpm', '--filter', 'x', 'test'],
      ['bun', 'test'],
      ['next', 'build'],
      ['vite', 'build'],
      ['cargo', 'test'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
    }
  });

  it('never matches a tool name inside an argument', () => {
    for (const argv of [
      ['git', 'commit', '-m', 'fix vitest'],
      ['grep', '-rn', 'tsc', '.'],
      ['cd', 'packages/next'],
      ['cat', 'vitest.config.ts'],
      ['echo', 'pnpm build'],
      ['cleo', 'show', 'T1'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('never flags --version/--help or watch/dev/serve modes', () => {
    for (const argv of [
      ['tsc', '--version'],
      ['vitest', '--help'],
      ['vitest', '--watch'],
      ['vitest', 'watch'],
      ['tsc', '-w'],
      ['jest', '--watchAll'],
      ['pnpm', 'dev'],
      ['npm', 'run', 'start'],
      ['next', 'dev'],
      ['vite'],
      ['pnpm', 'run', 'serve:docs'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });
});

describe('resolveRunClass', () => {
  it('a tool name in an argument does not make a command a test run', () => {
    expect(resolveRunClass(undefined, ['git', 'commit', '-m', 'fix vitest'], dir)).toBe(
      'scoped-build',
    );
  });

  it('workspace-wide builds are full builds; scoping wins over recursion', () => {
    expect(resolveRunClass(undefined, ['npm', 'run', 'build', '--workspaces'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['yarn', 'workspaces', 'foreach', 'run', 'build'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['turbo', 'run', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['nx', 'run-many', '-t', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['pnpm', '-r', '--filter', 'x', 'build'], dir)).toBe(
      'scoped-build',
    );
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages: []\n');
    expect(resolveRunClass(undefined, ['pnpm', 'build'], dir)).toBe('full-build');
  });

  it('bun test and go test are test runs', () => {
    expect(resolveRunClass(undefined, ['bun', 'test'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['go', 'test', './...'], dir)).toBe('test-run');
  });
});

describe('isPausable', () => {
  it('cargo holds cache and target locks: never paused (L-6)', () => {
    expect(isPausable('test-run', ['cargo', 'test'])).toBe(false);
    expect(isPausable('scoped-build', ['cargo', 'build'])).toBe(false);
    // T14093: a test run is never paused either; a build still is.
    expect(isPausable('test-run', ['npx', 'vitest', 'run'])).toBe(false);
    expect(isPausable('scoped-build', ['pnpm', 'run', 'build'])).toBe(true);
  });
});

describe('a run that executes tests is never paused (T14093)', () => {
  const noHook = () => false;
  const hooked = (hook: string) => hook === 'pre-push';

  it('vitest, pnpm test and node --test are never paused, whatever class they were given', () => {
    for (const argv of [
      ['npx', 'vitest', 'run', 'a.test.ts'],
      ['pnpm', 'test'],
      ['node', '--test', 'a.test.mjs'],
    ]) {
      expect(isPausable('scoped-build', argv, noHook), argv.join(' ')).toBe(false);
      expect(testPauseExemption('scoped-build', argv, noHook), argv.join(' ')).toMatch(
        /^it runs tests: its wall-clock test timeouts keep counting while it is stopped$/,
      );
    }
    expect(testPauseExemption('test-run', ['make', 'check'], noHook)).toMatch(/^a test run: /);
  });

  it('a git push whose hook is installed is never paused; a hook-free push and a build still pause', () => {
    expect(isPausable('scoped-build', ['git', 'push'], hooked)).toBe(false);
    expect(testPauseExemption('scoped-build', ['git', 'push'], hooked)).toMatch(
      /^it runs the pre-push hook, which may run tests/,
    );
    expect(isPausable('scoped-build', ['git', 'push'], noHook)).toBe(true);
    expect(isPausable('scoped-build', ['git', 'push', '--no-verify'], hooked)).toBe(true);
    expect(isPausable('scoped-build', ['pnpm', 'run', 'build'], hooked)).toBe(true);
    expect(testPauseExemption('scoped-build', ['tsc', '-b'], hooked)).toBeNull();
  });
});

describe('round 4: watch false positives and recognizer false negatives', () => {
  it('watch scripts, -w/--watch/--ui and serve targets are never heavy', () => {
    for (const argv of [
      ['pnpm', 'test:watch'],
      ['npm', 'run', 'test:watch'],
      ['pnpm', 'build:watch'],
      ['rollup', '-c', '-w'],
      ['vitest', '--ui'],
      ['nx', 'run', 'app:serve'],
      ['tsc', '-w'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('jest -w is maxWorkers, and -v is verbose for go test, pytest and cargo', () => {
    for (const argv of [
      ['jest', '-w', '2'],
      ['go', 'test', '-v', './...'],
      ['pytest', '-v'],
      ['cargo', 'test', '-v'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
    }
    expect(looksHeavy(['tsc', '-v'])).toBe(false); // version
  });

  it('dev as a flag value is not a dev mode', () => {
    expect(looksHeavy(['vite', 'build', '--mode', 'dev'])).toBe(true);
    expect(looksHeavy(['vitest', 'run', '--project', 'dev'])).toBe(true);
  });

  it('value-taking flags, npx -p and env -u resolve the real command word', () => {
    expect(commandTarget(['pnpm', 'run', '--filter', 'x', 'build'])).toMatchObject({
      script: 'build',
      scoped: true,
    });
    expect(commandTarget(['pnpm', '--reporter', 'append-only', 'test']).script).toBe('test');
    expect(commandTarget(['npx', '-p', 'typescript', 'tsc', '-b']).tool).toBe('tsc');
    expect(commandTarget(['env', '-u', 'FOO', 'tsc', '-b']).tool).toBe('tsc');
  });

  it('turbo and nx test tasks are test runs', () => {
    expect(resolveRunClass(undefined, ['turbo', 'run', 'test'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['turbo', 'test'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['nx', 'affected', '-t', 'test'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['turbo', 'run', 'build'], dir)).toBe('full-build');
  });
});

describe('round 5 (N5): classifier regressions', () => {
  it('turbo and nx watchers are never heavy: every task word and -t/--target value counts', () => {
    for (const argv of [
      ['turbo', 'run', 'dev'],
      ['npx', 'turbo', 'run', 'dev'],
      ['pnpm', 'turbo', 'run', 'dev'],
      ['turbo', 'run', 'start'],
      ['turbo', 'serve'],
      ['turbo', 'run', 'web#dev'],
      ['turbo', 'run', 'test:watch'],
      ['nx', 'run-many', '-t', 'serve'],
      ['nx', 'affected', '-t', 'dev'],
      ['nx', 'run-many', '--targets=build,serve'],
      ['nx', '--verbose', 'serve', 'app'],
      ['nx', 'run', 'app:serve:production'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('dev/start/preview count only as the first segment; watch/serve anywhere', () => {
    for (const argv of [
      ['pnpm', 'build:dev'],
      ['npm', 'run', 'build:dev'],
      ['pnpm', 'build:preview'],
      ['pnpm', 'test:dev'],
      ['turbo', 'run', 'build:dev'],
      ['nx', 'run', 'web:build:dev'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
    }
    for (const argv of [
      ['pnpm', 'dev'],
      ['pnpm', 'dev:web'],
      ['pnpm', 'start'],
      ['pnpm', 'preview'],
      ['pnpm', 'docs:serve'],
      ['pnpm', 'build:watch'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('-v / -V mean --version per tool', () => {
    for (const argv of [
      ['jest', '-v'],
      ['vitest', '-v'],
      ['pytest', '-V'],
      ['mocha', '-V'],
      ['cargo', '-V'],
      ['tsc', '-v'],
      ['tsc', '-V'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
    for (const argv of [
      ['pytest', '-v'],
      ['cargo', 'test', '-v'],
      ['go', 'test', '-v', './...'],
      ['go', 'test', '-V'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
    }
  });

  it('a turbo/nx run with a build is a full build before any test rule', () => {
    expect(resolveRunClass(undefined, ['turbo', 'run', 'build', 'test'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['turbo', 'run', 'test', 'build'], dir)).toBe('full-build');
    expect(resolveRunClass(undefined, ['nx', 'run-many', '-t', 'build', 'test'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['nx', 'run-many', '--targets=test,lint'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['turbo', 'run', 'build', '--filter=web'], dir)).toBe(
      'scoped-build',
    );
    expect(
      resolveRunClass(undefined, ['nx', 'run-many', '-t', 'build', '--projects=a,b'], dir),
    ).toBe('scoped-build');
    expect(resolveRunClass(undefined, ['nx', 'build', 'app'], dir)).toBe('scoped-build');
  });

  it('nx run <proj>:test and nx <target> test are test runs; dlx -p resolves the tool', () => {
    expect(resolveRunClass(undefined, ['nx', 'run', 'web:test'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['nx', 'run', 'web:test:ci'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['nx', 'test', 'web'], dir)).toBe('test-run');
    expect(resolveRunClass(undefined, ['nx', 'run-many', '--target', 'test'], dir)).toBe(
      'test-run',
    );
    expect(commandTarget(['pnpm', 'dlx', '-p', 'typescript', 'tsc', '-b']).tool).toBe('tsc');
    expect(commandTarget(['pnpm', 'dlx', '--package', 'typescript', 'tsc']).tool).toBe('tsc');
    expect(looksHeavy(['pnpm', 'dlx', '-p', 'typescript', 'tsc', '-b'])).toBe(true);
  });
});

describe('round 6 (R6-3): turbo value flags, --ui per tool, admin subcommands', () => {
  it('turbo --ui and --global-deps take a value: the run stays heavy and keeps its class', () => {
    expect(looksHeavy(['turbo', 'run', 'build', '--ui', 'stream'])).toBe(true);
    expect(resolveRunClass(undefined, ['turbo', 'run', 'build', '--ui', 'stream'], dir)).toBe(
      'full-build',
    );
    expect(resolveRunClass(undefined, ['turbo', 'run', 'test', '--ui', 'stream'], dir)).toBe(
      'test-run',
    );
    expect(resolveRunClass(undefined, ['turbo', 'run', 'test', '--global-deps', 'x'], dir)).toBe(
      'test-run',
    );
    expect(looksHeavy(['turbo', 'run', 'build', '--ui=stream'])).toBe(true);
  });

  it('--ui is a watcher only for vitest and playwright', () => {
    expect(isWatchCommand(['vitest', '--ui'])).toBe(true);
    expect(isWatchCommand(['npx', 'playwright', 'test', '--ui'])).toBe(true);
    expect(isWatchCommand(['turbo', 'run', 'test', '--ui', 'tui'])).toBe(false);
  });

  it('turbo watch and nx watch are watchers; admin subcommands are not heavy', () => {
    expect(isWatchCommand(['turbo', 'watch', 'build'])).toBe(true);
    expect(isWatchCommand(['nx', 'watch', '--all', '--', 'echo'])).toBe(true);
    for (const argv of [
      ['turbo', 'login'],
      ['turbo', 'prune', 'web'],
      ['nx', 'graph'],
      ['nx', 'show', 'projects'],
      ['nx', 'reset'],
    ]) {
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
    expect(looksHeavy(['turbo', 'run', 'build'])).toBe(true);
    expect(looksHeavy(['nx', 'build', 'web'])).toBe(true);
  });

  it('isWatchCommand matches every watcher looksHeavy rejects', () => {
    for (const argv of [
      ['pnpm', 'dev'],
      ['turbo', 'run', 'dev'],
      ['nx', 'run', 'app:serve'],
      ['tsc', '-w'],
      ['vite'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(true);
    }
    expect(isWatchCommand(['pnpm', 'build:dev'])).toBe(false);
  });
});

describe('round 7 (R7-1): CLEO commands are never paused', () => {
  it('cleo, ct, npx/pnpm cleo and node …/cleo: a lock holder whose heavy tool runs detached', () => {
    for (const argv of [
      ['cleo', 'verify', 'T1', '--gate', 'testsPassed', '--evidence', 'tool:test'],
      ['ct', 'verify', 'T1'],
      ['/usr/local/bin/cleo', 'verify', 'T1'],
      ['env', 'CLEO_SESSION_ID=s1', 'cleo', 'verify', 'T1'],
      ['npx', 'cleo', 'verify', 'T1'],
      ['npx', '-y', '@cleocode/cleo@latest', 'verify', 'T1'],
      ['pnpm', 'exec', 'cleo', 'verify', 'T1'],
      ['pnpm', 'dlx', '@cleocode/cleo', 'verify', 'T1'],
      ['pnpm', 'cleo', 'verify', 'T1'],
      ['node', '/opt/lib/node_modules/@cleocode/cleo/bin/cleo.js', 'verify', 'T1'],
      ['node', '--max-old-space-size=4096', 'packages/cleo/dist/cli/index.js', 'verify'],
      ['node', '-r', 'source-map-support/register', 'bin/cleo.js', 'verify'],
    ]) {
      expect(isPausable('test-run', argv), argv.join(' ')).toBe(false);
      expect(isPausable('scoped-build', argv), argv.join(' ')).toBe(false);
    }
  });

  it('cleo as an argument, a path segment or a package name changes nothing', () => {
    for (const argv of [
      ['pnpm', '--filter', '@cleocode/cleo', 'run', 'build'],
      ['node', 'scripts/build.mjs', 'cleo'],
      ['node', '-e', 'require("cleo")'],
      ['tsc', '-p', 'packages/cleo'],
    ]) {
      expect(isPausable('scoped-build', argv), argv.join(' ')).toBe(true);
    }
  });
});

describe('round 7 (R7-2): one-shot commands are not watchers', () => {
  it('--version/--help and one-shot next/vite subcommands', () => {
    for (const argv of [
      ['next', 'info'],
      ['next', 'telemetry'],
      ['next', '--help'],
      ['vite', '--version'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(false);
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
    for (const argv of [
      ['next', 'lint'],
      ['next', 'build'],
      ['vite', 'build'],
      ['vite', 'optimize'],
      ['vite', '-c', 'vite.config.ts', 'build'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(false);
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
      expect(resolveRunClass(undefined, argv, dir), argv.join(' ')).toBe('scoped-build');
    }
  });

  it('next with no subcommand, dev or start, and vite unless it builds, still serve', () => {
    for (const argv of [
      ['next'],
      ['next', 'dev'],
      ['next', 'start'],
      ['npx', 'next', 'dev', '-p', '3000'],
      ['vite'],
      ['vite', 'dev'],
      ['vite', 'serve'],
      ['vite', 'preview'],
      ['vite', '--port', '4000'],
      ['vite', 'build', '--watch'],
      ['vite', 'build', '-w'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(true);
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('a short flag value is not a watch subcommand', () => {
    for (const argv of [
      ['pytest', '-k', 'dev'],
      ['jest', '-t', 'start'],
      ['npx', 'vitest', '-t', 'serve'],
      ['vitest', 'run', '-t', 'dev'],
      ['mocha', '-g', 'watch'],
      ['pnpm', 'test', '-t', 'serve'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(false);
      expect(looksHeavy(argv), argv.join(' ')).toBe(true);
      expect(resolveRunClass(undefined, argv, dir), argv.join(' ')).toBe('test-run');
    }
    expect(isWatchCommand(['tsc', '-p', 'dev'])).toBe(false);
    expect(looksHeavy(['tsc', '-p', 'dev'])).toBe(true);
  });

  it('a real watch subcommand still counts', () => {
    for (const argv of [
      ['vitest', 'watch'],
      ['npx', 'vitest', '-t', 'x', 'dev'],
      ['webpack', 'serve'],
      ['cargo', 'watch'],
      ['pnpm', 'test', 'watch'],
      ['pnpm', 'dev', '--help'], // a script passes --help on to what it runs
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(true);
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
  });

  it('-w is watch only for tools where it means --watch', () => {
    for (const argv of [
      ['npx', 'prettier', '-w', '.'],
      ['gofmt', '-w', '.'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(false);
      expect(looksHeavy(argv), argv.join(' ')).toBe(false);
    }
    expect(isWatchCommand(['jest', '-w', '2'])).toBe(false);
    for (const argv of [
      ['tsc', '-w'],
      ['rollup', '-c', '-w'],
      ['webpack', '-w'],
      ['vitest', '-w'],
      ['mocha', '-w'],
      ['sass', '-w', 'in.scss:out.css'],
      ['npx', 'tailwindcss', '-i', 'in.css', '-w'],
    ]) {
      expect(isWatchCommand(argv), argv.join(' ')).toBe(true);
    }
  });

  it('esbuild --serve serves', () => {
    expect(isWatchCommand(['esbuild', 'app.ts', '--serve'])).toBe(true);
    expect(isWatchCommand(['esbuild', 'app.ts', '--bundle', '--serve=8000'])).toBe(true);
    expect(looksHeavy(['esbuild', 'app.ts', '--serve=8000'])).toBe(false);
    expect(looksHeavy(['esbuild', 'app.ts', '--bundle'])).toBe(true);
  });
});

describe('namedTestFileCount (T13132)', () => {
  it('counts the test files a test run names', () => {
    expect(namedTestFileCount('test-run', ['pnpm', 'exec', 'vitest', 'run', 'src/a.test.ts'])).toBe(
      1,
    );
    expect(
      namedTestFileCount('test-run', [
        'npx',
        'vitest',
        'run',
        'a.spec.mjs',
        'b.test.tsx',
        '-t',
        'x',
      ]),
    ).toBe(2);
  });

  it('is null for a whole suite, a filter, or a run that is not a test run', () => {
    expect(namedTestFileCount('test-run', ['pnpm', 'test'])).toBeNull();
    expect(namedTestFileCount('test-run', ['npx', 'vitest', 'run', 'governor'])).toBeNull();
    expect(namedTestFileCount('scoped-build', ['tsc', 'a.test.ts'])).toBeNull();
  });

  it('skips the value of --exclude and gives up on a glob (#1865 LOW-3)', () => {
    expect(namedTestFileCount('test-run', ['vitest', 'run', '--exclude', 'a.test.ts'])).toBeNull();
    expect(
      namedTestFileCount('test-run', ['vitest', 'run', 'b.test.ts', '--exclude', 'a.test.ts']),
    ).toBe(1);
    expect(namedTestFileCount('test-run', ['vitest', 'run', 'src/**/*.test.ts'])).toBeNull();
  });
});

describe('isWholeSuiteTestRun (T13236)', () => {
  let pkgDir: string;
  beforeEach(() => {
    pkgDir = mkdtempSync(join(tmpdir(), 'cleo-whole-suite-'));
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        scripts: {
          test: 'vitest run',
          'test:pkg': 'vitest run --project',
          'test:cleo': 'cd ../.. && vitest run packages/cleo/src',
          'test:node': 'node --test',
          'test:changed': 'pnpm --filter "...[HEAD~1]" run test',
        },
      }),
    );
  });
  afterEach(() => rmSync(pkgDir, { recursive: true, force: true }));

  it.each([
    [['vitest', 'run']],
    [['pnpm', 'exec', 'vitest', 'run']],
    [['npx', 'vitest', 'run']],
    [['pnpm', 'vitest', 'run']],
    [['pnpm', '--filter', '@cleocode/core', 'exec', 'vitest', 'run']],
    [['pnpm', 'exec', 'vitest', 'run', '--reporter', 'json']],
    [['pnpm', 'exec', 'vitest', 'run', '--reporter=json', '--maxWorkers', '2']],
    [['vitest', 'run', '--exclude', 'a.test.ts']],
    [['vitest', 'run', '--', '--silent']],
    // The quoted empty list and the current directory narrow nothing (#1897 review MED).
    [['pnpm', 'exec', 'vitest', 'run', '']],
    [['pnpm', 'exec', 'vitest', 'run', '   ']],
    [['pnpm', 'exec', 'vitest', 'run', '.']],
    [['pnpm', 'exec', 'vitest', 'run', './']],
    [['pnpm', 'exec', 'vitest', 'run', '', '--reporter', 'dot']],
    [['vitest', 'run', '-t', '']],
    [['vitest', 'run', '--project=']],
    // Package scripts that run vitest, with nothing narrowing them.
    [['pnpm', 'test']],
    [['pnpm', 'run', 'test']],
    [['pnpm', '-r', 'test']],
    [['pnpm', '--filter', '@cleocode/core', 'test']],
    [['npm', 'test']],
    [['pnpm', 'test', '']],
    [['pnpm', 'run', 'test:cleo']],
    [['pnpm', 'test:pkg']],
    // T13277: a script that delegates to `pnpm --filter <git selector> run test`
    // is followed; the git selector matches a superset, whose `test` runs vitest.
    [['pnpm', 'run', 'test:changed']],
  ])('%j is the whole suite', (argv) => {
    expect(isWholeSuiteTestRun(argv, pkgDir)).toBe(true);
  });

  it.each([
    [['vitest', 'run', 'src/a.test.ts']],
    [['pnpm', 'exec', 'vitest', 'run', 'src/cloud']],
    [['vitest', 'run', '--project', 'core']],
    [['vitest', 'run', '--project=core']],
    [['vitest', 'run', '-t', 'parses']],
    [['vitest', 'run', '--testNamePattern=parses']],
    [['vitest', 'run', '--changed']],
    [['vitest', 'related', 'src/a.ts']],
    [['vitest', 'list']],
    [['vitest', 'run', '--reporter', 'json', 'src/a.test.ts']],
    [['vitest', 'run', '--unknown-flag', 'value']],
    [['pnpm', 'test', 'src/a.test.ts']],
    [['pnpm', '--filter', '@cleocode/core', 'test', 'src/a.test.ts']],
    [['pnpm', 'test', '--', '-t', 'parses']],
    [['pnpm', 'test:pkg', '@cleocode/core']],
    [['pnpm', 'run', 'test:node']],
    [['pnpm', 'run', 'no-such-script']],
    [['tsc', '-b']],
    [['jest']],
  ])('%j is narrowed or not a vitest run', (argv) => {
    expect(isWholeSuiteTestRun(argv, pkgDir)).toBe(false);
  });

  it('a script with no package.json up the tree is not refused', () => {
    const bare = mkdtempSync(join(tmpdir(), 'cleo-no-pkg-'));
    try {
      expect(isWholeSuiteTestRun(['pnpm', 'test'], bare)).toBe(false);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('isWholeSuiteTestRun across a workspace (T13277)', () => {
  let ws: string;
  const write = (rel: string, body: string): void => {
    mkdirSync(join(ws, rel, '..'), { recursive: true });
    writeFileSync(join(ws, rel), body);
  };
  const pkg = (rel: string, name: string, test: string): void =>
    write(join(rel, 'package.json'), JSON.stringify({ name, scripts: { test } }));

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'cleo-whole-suite-ws-'));
    // A root whose `test` delegates, a vitest package and a non-vitest one.
    write('package.json', JSON.stringify({ name: 'root', scripts: { test: 'pnpm -r test' } }));
    write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n  # comment\n  - tools/cli\n');
    pkg('packages/a', '@x/a', 'vitest run');
    pkg('packages/b', '@x/b', 'node --test');
    pkg('tools/cli', '@x/cli', 'cd ../.. && vitest run tools/cli/src');
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it.each([
    [['pnpm', '-r', 'test']],
    [['pnpm', 'test']], // the root delegates to `pnpm -r test`
    [['pnpm', '--filter', '@x/a', 'test']],
    [['pnpm', '--filter=@x/a', 'run', 'test']],
    [['pnpm', '-F', '@x/cli', 'test']],
    [['pnpm', '--filter', '@x/*', 'test']],
    [['pnpm', '--filter', './packages/a', 'test']],
    [['pnpm', '--filter', '{packages/a}', 'test']],
    [['pnpm', '--filter', '@x/b...', 'test']], // a graph selector: a superset
    [['pnpm', '--filter', '...[HEAD~1]', 'test']], // a git selector: a superset
    [['pnpm', '--filter', '@x/b', '--filter', '@x/a', 'test']],
    [['pnpm', '-C', 'packages/a', 'test']],
    // T13280: an exclusion-only filter selects every OTHER package.
    [['pnpm', '--filter', '!@x/a', 'test']],
    [['pnpm', '--filter', '!@x/b', 'test']],
    // A graph exclusion's exact set is unknown: it subtracts nothing.
    [['pnpm', '--filter', '!@x/a...', '--filter', '!@x/cli', 'test']],
  ])('%j is the whole suite', (argv) => {
    expect(isWholeSuiteTestRun(argv, ws)).toBe(true);
  });

  it.each([
    [['pnpm', '--filter', '@x/b', 'test']],
    [['pnpm', '--filter', './packages/b', 'test']],
    [['pnpm', '--filter', '@x/nope', 'test']],
    [['pnpm', '--filter', '@x/a', 'test', 'src/a.test.ts']],
    [['pnpm', '-r', 'test', '--', '-t', 'parses']],
    [['pnpm', '-C', 'packages/b', 'test']],
    // T13280: exclusions subtract precisely.
    [['pnpm', '--filter', '!@x/a', '--filter', '!@x/cli', 'test']],
    [['pnpm', '--filter', '@x/b', '--filter', '!@x/a', 'test']],
    [['pnpm', '--filter', '@x/*', '--filter', '!@x/a', '--filter', '!@x/cli', 'test']],
  ])('%j is narrowed or runs no vitest suite', (argv) => {
    expect(isWholeSuiteTestRun(argv, ws)).toBe(false);
  });

  it('a workspace whose packages run no vitest is not refused, even recursively', () => {
    pkg('packages/a', '@x/a', 'node --test');
    pkg('tools/cli', '@x/cli', 'node --test');
    expect(isWholeSuiteTestRun(['pnpm', '-r', 'test'], ws)).toBe(false);
    expect(isWholeSuiteTestRun(['pnpm', 'test'], ws)).toBe(false);
  });

  it('npm/yarn `workspaces` globs are read when there is no pnpm-workspace.yaml', () => {
    rmSync(join(ws, 'pnpm-workspace.yaml'));
    write(
      'package.json',
      JSON.stringify({
        name: 'root',
        workspaces: ['packages/*'],
        scripts: { test: 'node --test' },
      }),
    );
    expect(isWholeSuiteTestRun(['pnpm', '-r', 'test'], ws)).toBe(true);
    expect(isWholeSuiteTestRun(['pnpm', '--filter', '@x/b', 'test'], ws)).toBe(false);
  });

  it('a quoted selector inside a delegating script is matched (T13280)', () => {
    write(
      'package.json',
      JSON.stringify({ name: 'root', scripts: { test: 'pnpm --filter "@x/a" run test' } }),
    );
    expect(isWholeSuiteTestRun(['pnpm', 'test'], ws)).toBe(true);
    write(
      'package.json',
      JSON.stringify({ name: 'root', scripts: { test: "pnpm --filter '@x/b' run test" } }),
    );
    expect(isWholeSuiteTestRun(['pnpm', 'test'], ws)).toBe(false);
  });

  it('a malformed package.json is skipped, not trusted', () => {
    write('packages/a/package.json', '{ not json');
    expect(isWholeSuiteTestRun(['pnpm', '--filter', '@x/a', 'test'], ws)).toBe(false);
  });
});

describe('runFootprint sizes by real scope (T13367)', () => {
  const size = (...argv: string[]) => runFootprint(argv).size;

  it('a native formatter on named paths is light', () => {
    expect(size('pnpm', 'biome', 'check', 'a.ts', 'b.ts')).toBe('light');
    expect(size('pnpm', 'exec', 'biome', 'format', '--write', 'a.ts')).toBe('light');
    expect(size('npx', 'biome', 'lint', '--max-diagnostics', '50', 'src/a.ts')).toBe('light');
  });

  it('a formatter on the whole tree or with no paths keeps its class', () => {
    expect(size('pnpm', 'biome', 'check', '.')).toBe('class');
    expect(size('pnpm', 'biome', 'check')).toBe('class');
    expect(size('pnpm', 'biome', 'check', '--write')).toBe('class');
  });

  it('eslint and prettier on named files are one process', () => {
    expect(size('pnpm', 'exec', 'eslint', 'src/a.ts')).toBe('single-process');
    expect(size('pnpm', 'prettier', '--check', 'a.md')).toBe('single-process');
    expect(size('eslint', '-c', 'cfg.js', '.')).toBe('class');
  });

  it('tsc without -b is one process (T13440); tsc -b and a workspace fan-out keep their class', () => {
    expect(size('pnpm', 'exec', 'tsc', '--noEmit', '-p', 'packages/core')).toBe('single-process');
    expect(size('tsc', '--project=packages/cleo/tsconfig.json')).toBe('single-process');
    expect(size('tsc', '-b')).toBe('class');
    expect(size('tsc', '-b', '-p', 'packages/core')).toBe('class');
    // T13440: tsc without -b is one process whatever it checks.
    expect(size('tsc', '-p', '.')).toBe('single-process');
    expect(size('tsc', '-p', 'tsconfig.json')).toBe('single-process');
    expect(size('tsc', '--noEmit')).toBe('single-process');
    expect(size('pnpm', 'exec', 'tsc', '--noEmit')).toBe('single-process');
    expect(size('npx', 'tsc')).toBe('single-process');
    expect(size('tsc', '--build')).toBe('class');
    expect(size('pnpm', '-r', 'exec', 'tsc', '--noEmit')).toBe('class');
    // T13459: --filter / -F / --dir exec fans out per package too.
    expect(size('pnpm', '--filter', './packages/**', 'exec', 'tsc', '--noEmit')).toBe('class');
    expect(size('pnpm', '-F', 'core', 'exec', 'tsc', '--noEmit')).toBe('class');
  });

  it('a package-manager install, add or update is one process (T13914)', () => {
    expect(size('pnpm', 'install', '--lockfile-only')).toBe('single-process');
    expect(size('pnpm', 'add', '-D', 'left-pad')).toBe('single-process');
    expect(size('npm', 'ci')).toBe('single-process');
    expect(size('pnpm', '--filter', 'core', 'install')).toBe('single-process');
    expect(runFootprint(['pnpm', 'install']).reason).toBe(
      'pnpm install (one package-manager process)',
    );
  });

  it('builds and test runs keep their class', () => {
    expect(size('pnpm', 'run', 'build')).toBe('class');
    expect(size('pnpm', 'run', 'typecheck')).toBe('class');
    expect(size('pnpm', 'exec', 'vitest', 'run', 'a.test.ts')).toBe('class');
  });

  it('names the reason', () => {
    expect(runFootprint(['biome', 'check', 'a.ts']).reason).toBe('biome check on 1 named path');
  });
});

describe('git is charged light; its hook decides (T13452)', () => {
  it('git commands run no heavy tool', () => {
    expect(runFootprint(['git', 'push', '-u', 'origin', 'x'])).toEqual({
      size: 'light',
      reason: 'git push runs no heavy tool',
    });
    expect(runFootprint(['git', 'status']).size).toBe('light');
  });

  it('names the hooks a git command may run, unless --no-verify skips them', () => {
    expect(gitHookFor(['git', 'push', '-u', 'origin', 'x'])).toEqual({
      hooks: ['pre-push'],
      globals: [],
    });
    expect(gitHookFor(['git', 'commit', '-m', 'x'])?.hooks).toEqual([
      'pre-commit',
      'prepare-commit-msg',
      'commit-msg',
      'post-commit',
    ]);
    // --no-verify skips pre-commit and commit-msg, not prepare-commit-msg or post-commit.
    expect(gitHookFor(['git', 'commit', '-n', '-m', 'x'])?.hooks).toEqual([
      'prepare-commit-msg',
      'post-commit',
    ]);
    expect(gitHookFor(['git', 'push', '--no-verify'])).toBeNull();
    expect(gitHookFor(['git', 'pull'])?.hooks).toContain('post-merge');
    expect(gitHookFor(['git', 'switch', 'main'])?.hooks).toEqual(['post-checkout']);
    expect(gitHookFor(['git', 'status'])).toBeNull();
    expect(gitHookFor(['pnpm', 'run', 'push'])).toBeNull();
  });

  it('skips value-taking global options to find the subcommand, and passes them to the probe (T13458)', () => {
    expect(gitHookFor(['git', '-C', '/repo', 'push'])).toEqual({
      hooks: ['pre-push'],
      globals: ['-C', '/repo'],
    });
    expect(gitHookFor(['git', '-c', 'core.hooksPath=.h', '--no-pager', 'push'])).toEqual({
      hooks: ['pre-push'],
      globals: ['-c', 'core.hooksPath=.h', '--no-pager'],
    });
    expect(parseGitInvocation(['git', '-C'])).toEqual({ globals: ['-C'], sub: null, args: [] });
  });

  it('gc, repack, fsck, clone and an unparseable git command keep their class (T13458)', () => {
    for (const argv of [
      ['git', 'gc', '--aggressive'],
      ['git', 'repack', '-a', '-d'],
      ['git', '-C', '/r', 'fsck'],
      ['git', 'clone', 'u'],
      ['git', '-C'],
    ]) {
      expect(runFootprint(argv).size, argv.join(' ')).toBe('class');
    }
    expect(runFootprint(['git', '-C', '/repo', 'push']).reason).toBe('git push runs no heavy tool');
  });

  it('a git command that runs another command keeps its class (T14398)', () => {
    for (const [argv, reason] of [
      [['git', 'rebase', '-x', 'pnpm test', 'main'], 'git rebase --exec runs another command'],
      [['git', 'rebase', '--exec', 'make', 'main'], 'git rebase --exec runs another command'],
      [['git', 'rebase', '--exec=make', 'main'], 'git rebase --exec runs another command'],
      [['git', 'rebase', '-ix', 'make', 'main'], 'git rebase --exec runs another command'],
      [['git', 'rebase', '-xmake', 'main'], 'git rebase --exec runs another command'],
      [['git', 'bisect', 'run', 'pnpm', 'vitest', 'run'], 'git bisect run runs another command'],
      [['git', 'submodule', 'foreach', 'pnpm build'], 'git submodule foreach runs another command'],
      [
        ['git', '-C', '/r', 'submodule', '--quiet', 'foreach', 'make'],
        'git submodule foreach runs another command',
      ],
      [
        ['git', 'filter-branch', '--tree-filter', 'make'],
        'git filter-branch runs its filter commands',
      ],
    ] as const) {
      expect(runFootprint(argv), argv.join(' ')).toEqual({ size: 'class', reason });
    }
    for (const argv of [
      ['git', 'rebase', '-i', 'main'],
      ['git', 'rebase', '-X', 'theirs', 'main'],
      ['git', 'bisect', 'start'],
      ['git', 'submodule', 'update', '--init'],
    ]) {
      expect(runFootprint(argv).size, argv.join(' ')).toBe('light');
    }
  });

  it('a git shell alias keeps its class, inline or configured (T14405)', () => {
    expect(runFootprint(['git', '-c', 'alias.t=!pnpm test', 't'])).toEqual({
      size: 'class',
      reason: 'git -c alias.t runs another command',
    });
    // Configured: what git says the alias is, asked with the command's globals.
    const configured = new Map([
      ['t', '!pnpm test'],
      ['co', 'checkout'],
    ]);
    const asked: Array<readonly string[]> = [];
    const aliasOf = (name: string, globals: readonly string[]): string | null => {
      asked.push([name, ...globals]);
      return configured.get(name) ?? null;
    };
    expect(runFootprint(['git', '-C', '/r', 't'], aliasOf)).toEqual({
      size: 'class',
      reason: 'git t is a shell alias',
    });
    expect(asked).toEqual([['t', '-C', '/r']]);
    // An alias for another git command, and no alias at all, stay light.
    expect(runFootprint(['git', 'co', 'main'], aliasOf).size).toBe('light');
    expect(runFootprint(['git', 'status'], aliasOf).size).toBe('light');
    expect(runFootprint(['git', '-c', 'alias.co=checkout', 'co', 'main']).size).toBe('light');
  });

  it('an inline config key whose value git runs keeps its class (T14405)', () => {
    for (const [globals, key] of [
      [['-c', 'core.sshCommand=pnpm test'], 'core.sshCommand'],
      [['-c', 'core.fsmonitor=pnpm build'], 'core.fsmonitor'],
      [['-C', '/r', '-c', 'CORE.PAGER=less -R'], 'CORE.PAGER'],
      [['-c', 'core.editor=code --wait'], 'core.editor'],
      [['-c', 'sequence.editor=make'], 'sequence.editor'],
      [['-c', 'pager.log=make'], 'pager.log'],
      [['-c', 'diff.external=make'], 'diff.external'],
      [['-c', 'credential.helper=!make'], 'credential.helper'],
      [['-c', 'credential.https://x.dev.helper=make'], 'credential.https://x.dev.helper'],
      [['-c', 'filter.lfs.smudge=make'], 'filter.lfs.smudge'],
      [['-c', 'merge.ours.driver=make'], 'merge.ours.driver'],
      [['-c', 'hook.t.command=make'], 'hook.t.command'],
      [['-c', 'remote.origin.uploadpack=make'], 'remote.origin.uploadpack'],
      [['-c', 'gpg.ssh.program=make'], 'gpg.ssh.program'],
      [['-c', 'submodule.a.update=!make'], 'submodule.a.update'],
      // --config-env: the value is not on the command line.
      [['--config-env=core.sshCommand=CMD'], 'core.sshCommand'],
      [['--config-env', 'alias.t=CMD'], 'alias.t'],
    ] as const) {
      expect(runFootprint(['git', ...globals, 'status']), globals.join(' ')).toEqual({
        size: 'class',
        reason: `git -c ${key} runs another command`,
      });
    }
    // A key git runs nothing from, an empty value and a light utility stay light.
    for (const globals of [
      ['-c', 'user.name=x', '-c', 'core.hooksPath=.h'],
      ['-c', 'core.fsmonitor=false'],
      ['-c', 'core.fsmonitor'],
      ['-c', 'core.editor=true'],
      ['-c', 'core.pager=cat'],
      ['-c', 'credential.helper='],
      ['-c', 'submodule.a.update=rebase'],
      ['-C', '-c', 'status'],
    ]) {
      expect(runFootprint(['git', ...globals, 'status']).size, globals.join(' ')).toBe('light');
    }
  });

  it('git rebase may run the post-checkout hook (T14398)', () => {
    expect(gitHookFor(['git', 'rebase', 'main'])?.hooks).toEqual([
      'pre-rebase',
      'post-checkout',
      'post-rewrite',
    ]);
    expect(gitHookFor(['git', 'rebase', '--no-verify', 'main'])?.hooks).toEqual([
      'post-checkout',
      'post-rewrite',
    ]);
  });

  it('--class light aliases (light, lint, check) and native light tool detection (T15243)', () => {
    expect(RUN_CLASS_ALIASES.light).toBe('light');
    expect(RUN_CLASS_ALIASES.lint).toBe('light');
    expect(RUN_CLASS_ALIASES.check).toBe('light');
    expect(resolveRunClass('light', ['stylua', '--check', 'src'], '/repo')).toBe('light');
    expect(resolveRunClass('lint', ['selene', 'src'], '/repo')).toBe('light');
    expect(resolveRunClass('check', ['pnpm', 'exec', 'vitest', 'run', 'a.test.ts'], '/repo')).toBe(
      'light',
    );
    expect(nativeLightToolOf(['stylua', '--check', 'src'])).toBe('stylua');
    expect(nativeLightToolOf(['selene', 'src'])).toBe('selene');
    expect(nativeLightToolOf(['pnpm', 'biome', 'check', '.'])).toBe('biome');
    expect(nativeLightToolOf(['ruff', 'check', '.'])).toBe('ruff');
    expect(nativeLightToolOf(['pnpm', 'exec', 'vitest', 'run', 'a.test.ts'])).toBeNull();
    expect(nativeLightToolOf(['pnpm', 'exec', 'eslint', 'a.ts'])).toBeNull();
  });

  it('unwraps recognisable single simple sh -c / bash -c commands and rejects compound or dynamic ones (T15853)', () => {
    expect(unwrapShellCommand(['sh', '-c', 'node markers.ts'])).toEqual(['node', 'markers.ts']);
    expect(unwrapShellCommand(['bash', '-c', 'pnpm exec biome check src/a.ts'])).toEqual([
      'pnpm',
      'exec',
      'biome',
      'check',
      'src/a.ts',
    ]);
    expect(unwrapShellCommand(['bash', '-lc', 'pnpm exec vitest run "src/a b.test.ts"'])).toEqual([
      'pnpm',
      'exec',
      'vitest',
      'run',
      'src/a b.test.ts',
    ]);
    expect(unwrapShellCommand(['sh', '-ec', "node 'scripts/markers.ts'"])).toEqual([
      'node',
      'scripts/markers.ts',
    ]);

    // Compound, dynamic, glob, redirection, builtin, or heap-raising wrappers return null.
    expect(unwrapShellCommand(['sh', '-c', 'node markers.ts && pnpm test'])).toBeNull();
    expect(unwrapShellCommand(['bash', '-c', 'pnpm build | tee out.log'])).toBeNull();
    expect(unwrapShellCommand(['sh', '-c', 'node $SCRIPT'])).toBeNull();
    expect(unwrapShellCommand(['bash', '-c', 'node "$(echo a.js)"'])).toBeNull();
    expect(unwrapShellCommand(['sh', '-c', 'cd packages/core && pnpm test'])).toBeNull();
    expect(unwrapShellCommand(['sh', '-c', 'node *.ts'])).toBeNull();
    expect(
      unwrapShellCommand(['sh', '-c', 'NODE_OPTIONS=--max-old-space-size=16384 node a.ts']),
    ).toBeNull();
    expect(unwrapShellCommand(['sh', '-c', 'node a.ts', '_', 'extra-arg'])).toBeNull();

    // Sizing flows use the unwrapped command when recognisable.
    expect(nodeScriptOf(['sh', '-c', 'node markers.ts'])).toBe('markers.ts');
    expect(resolveRunClass(undefined, ['bash', '-c', 'pnpm exec vitest run a.test.ts'], dir)).toBe(
      'test-run',
    );
    expect(namedTestFileCount('test-run', ['bash', '-c', 'pnpm exec vitest run a.test.ts'])).toBe(
      1,
    );
    expect(runFootprint(['bash', '-c', 'pnpm exec biome check src/a.ts']).size).toBe('light');
  });
});
