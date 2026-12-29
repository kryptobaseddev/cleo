/**
 * Tests for the CI platform and shard decision (T13143): when macOS runs, how
 * each OS shards, darwin detection on a pull request's diff, and the ci.yml
 * wiring that every OS-matrixed job reads it from.
 *
 * @task T13143
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  detectDarwin,
  hasMacosLabel,
  LINUX_SHARDS,
  MACOS_LABEL,
  MACOS_PR_SHARDS,
  MACOS_SHARDS,
  macosDecision,
  macosTestFiles,
  NODE_FLOOR,
  NODE_VERSIONS,
  nodeVersions,
  platformMatrix,
  touchesMacos,
} from '../ci-platform-matrix.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/ci-platform-matrix.mjs');

describe('platformMatrix', () => {
  const oses = (m) => [...new Set(m.testMatrix.map((j) => j.os))];

  it('runs macOS in merge groups and on a macos-labelled pull request only (T14367)', () => {
    // T14104: macos-main.yml owns scheduled macOS validation.
    expect(platformMatrix('schedule', true).buildOs).toEqual(['ubuntu-latest']);
    expect(platformMatrix('merge_group', false).buildOs).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(platformMatrix('pull_request', true).buildOs).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(platformMatrix('pull_request', false).buildOs).toEqual(['ubuntu-latest']);
    expect(platformMatrix('push', true).buildOs).toEqual(['ubuntu-latest']);
    expect(oses(platformMatrix('workflow_dispatch', false))).toEqual(['ubuntu-latest']);
  });

  it(`shards Linux ${LINUX_SHARDS} ways and macOS ${MACOS_SHARDS} ways, each a complete 1..N set`, () => {
    const { testMatrix, macosTestMatrix } = platformMatrix('merge_group', false);
    for (const [os, total, m] of [
      ['ubuntu-latest', LINUX_SHARDS, testMatrix],
      ['macos-latest', MACOS_SHARDS, macosTestMatrix],
    ]) {
      expect(m.every((j) => j.os === os)).toBe(true);
      const jobs = m.filter((j) => j.node === NODE_FLOOR);
      expect(jobs.map((j) => j.shard)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
      expect(jobs.every((j) => j.total === total)).toBe(true);
    }
  });

  it('gives a pull request two macOS shards, since it runs only a selection there (T16445)', () => {
    const macos = (event) => platformMatrix(event, true).macosTestMatrix;
    expect(MACOS_SHARDS).toBe(10);
    expect(MACOS_PR_SHARDS).toBe(2);
    expect(macos('pull_request').map((j) => [j.shard, j.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(macos('merge_group')).toHaveLength(MACOS_SHARDS);
    expect(macos('schedule')).toHaveLength(0);
  });
});

describe('macosTestFiles (T16445)', () => {
  const files = {
    'src/lock.ts': "if (process.platform === 'darwin') a();\n",
    'src/plain.ts': 'export const a = 1;\n',
    'src/darwin-backend.ts': 'export const b = 1;\n',
    'src/__tests__/mac.test.ts': "it.runIf(process.platform === 'darwin')('x', f);\n",
    'src/__tests__/lock.test.ts': "import { a } from '../lock.js';\n",
    'src/__tests__/backend.test.ts': "import { b } from '../darwin-backend.js';\n",
    'src/__tests__/plain.test.ts': "import { a } from '../plain.js';\n",
    'src/__tests__/win.test.ts': "if (process.platform === 'win32') a();\n",
  };
  const base = { ...files, 'src/plain.ts': "export const a = process.platform === 'darwin';\n" };
  const selectFrom = (before, ...changed) =>
    macosTestFiles(
      Object.keys(files),
      changed,
      (f) => files[f],
      (f) => before[f],
    ).map((f) => path.basename(f));
  const select = (...changed) => selectFrom(files, ...changed);

  it('always takes the tests with Mac-specific code, not those that only split off Windows', () => {
    expect(select()).toEqual(['mac.test.ts']);
  });

  it('adds changed tests and the tests that import a changed Mac-specific module', () => {
    expect(select('src/__tests__/plain.test.ts')).toEqual(['mac.test.ts', 'plain.test.ts']);
    expect(select('src/lock.ts')).toEqual(['lock.test.ts', 'mac.test.ts']);
    expect(select('src/darwin-backend.ts')).toEqual(['backend.test.ts', 'mac.test.ts']);
    expect(select('src/plain.ts')).toEqual(['mac.test.ts']);
  });

  it('adds the tests of a module whose last Mac check is removed', () => {
    expect(selectFrom(base, 'src/plain.ts')).toEqual(['mac.test.ts', 'plain.test.ts']);
  });
});

describe('Node versions (T14055, owner D11196; T14367)', () => {
  it('runs the floor and Node 26, floor first, the floor equal to root engines.node', () => {
    expect(NODE_VERSIONS).toEqual([NODE_FLOOR, '26']);
    const root = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(root.engines.node).toBe(`>=${NODE_FLOOR}`);
  });

  it('runs floor-only unit shards on pull requests and main pushes (T15792)', () => {
    for (const event of ['pull_request', 'push'])
      expect(nodeVersions(event), event).toEqual([NODE_FLOOR]);
    for (const event of ['schedule', 'merge_group', 'workflow_dispatch'])
      expect(nodeVersions(event), event).toEqual(NODE_VERSIONS);
  });

  it.each([
    'pull_request',
    'push',
    'schedule',
    'merge_group',
    'workflow_dispatch',
  ])('%s: every Linux shard runs on each of its Node versions, macOS on the floor only', (event) => {
    const { testMatrix: m, macosTestMatrix } = platformMatrix(event, true);
    for (const node of NODE_VERSIONS) {
      const linux = m.filter((j) => j.os === 'ubuntu-latest' && j.node === node);
      const expected = nodeVersions(event).includes(node) ? LINUX_SHARDS : 0;
      expect(linux.map((j) => j.shard)).toEqual(Array.from({ length: expected }, (_, i) => i + 1));
    }
    expect(macosTestMatrix.every((j) => j.node === NODE_FLOOR)).toBe(true);
  });
});

describe('macosDecision (T14367, owner D11238)', () => {
  it('a darwin-specific pull request runs macOS and gets the label added', () => {
    expect(macosDecision('pull_request', true, false)).toEqual({ runMacos: true, addLabel: true });
  });
  it('a labelled pull request runs macOS; the label is never added twice', () => {
    expect(macosDecision('pull_request', false, true)).toEqual({ runMacos: true, addLabel: false });
    expect(macosDecision('pull_request', true, true)).toEqual({ runMacos: true, addLabel: false });
  });
  it('an unlabelled non-darwin pull request runs no macOS job', () => {
    expect(macosDecision('pull_request', false, false)).toEqual({
      runMacos: false,
      addLabel: false,
    });
  });
  it('runs macOS in merge groups and keeps main CI on Linux', () => {
    expect(macosDecision('merge_group', false, false)).toEqual({ runMacos: true, addLabel: false });
    for (const event of ['push', 'schedule', 'workflow_dispatch'])
      expect(macosDecision(event, true, true), event).toEqual({ runMacos: false, addLabel: false });
  });
});

describe('hasMacosLabel (T14367)', () => {
  it('reads the label from a JSON list, and treats anything else as no label', () => {
    expect(MACOS_LABEL).toBe('macos');
    expect(hasMacosLabel('["bug","macos"]')).toBe(true);
    expect(hasMacosLabel('["macos-regression"]')).toBe(false);
    expect(hasMacosLabel('[]')).toBe(false);
    expect(hasMacosLabel(undefined)).toBe(false);
    expect(hasMacosLabel('not json')).toBe(false);
    expect(hasMacosLabel('{"macos":true}')).toBe(false);
  });
});

describe('detectDarwin', () => {
  it('a darwin- or macOS-named path is darwin-specific; a changeset or doc is not', () => {
    expect(detectDarwin(['packages/core/src/resources/darwin-backend.ts'], '').darwin).toBe(true);
    expect(detectDarwin(['packages/x/src/macos/paths.ts'], '').darwin).toBe(true);
    expect(detectDarwin(['.changeset/macos-suite-green.md'], '').darwin).toBe(false);
    expect(detectDarwin(['docs/macos-notes.md'], '').darwin).toBe(false);
    expect(detectDarwin(['packages/core/src/darwinism.ts'], '').darwin).toBe(false);
  });

  it('a benchmark or its test is not darwin-specific, any other script is (T16399)', () => {
    const patch = (file) =>
      `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n+const os = process.platform;\n`;
    for (const file of [
      'scripts/bench/akb-read.mjs',
      'scripts/__tests__/agentmbx-ab.test.mjs',
      'scripts/__tests__/akb-reference.test.mjs',
      'scripts/__tests__/brain-recall-bench.test.mjs',
      'scripts/__tests__/scorecard.test.mjs',
    ]) {
      expect(detectDarwin([file], patch(file)).darwin, file).toBe(false);
      const both = patch(file) + patch('scripts/ci-duration-shards.mjs');
      expect(detectDarwin([file], both).darwin, file).toBe(true);
    }
    for (const other of [
      'scripts/__tests__/agentmbx-rpc-daemon.test.mjs',
      'scripts/__tests__/ci-platform-matrix.test.mjs',
    ]) {
      expect(detectDarwin([other], patch(other)).darwin, other).toBe(true);
    }
  });

  it('a changed line that adds or removes a platform check is darwin-specific', () => {
    const patch = (line) => `--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n${line}\n`;
    for (const line of [
      "+if (process.platform === 'darwin') return;",
      '-  const p = os.platform();',
      "+  case 'darwin':",
      '+#[cfg(target_os = "macos")]',
      "+if (os.type() === 'Darwin') {",
      '+if [ "$(uname)" = "Darwin" ]; then',
      "+    if: matrix.os == 'macos-latest'",
      "+    if: runner.os == 'macOS'",
      "+  if (process.platform === 'linux') return;",
      "+  return process.platform !== 'win32' && process.platform !== 'linux';",
      '+  switch (process.platform) {',
      "+        if: runner.os != 'Linux'",
      "+        if: runner.os == 'Linux'",
      '+        if: runner.os == env.TARGET_OS',
    ]) {
      expect(detectDarwin(['packages/core/src/x.ts'], patch(line)).darwin, line).toBe(true);
    }
    expect(
      detectDarwin(['packages/core/src/x.ts'], patch('+const a = detectPlatform();')).darwin,
    ).toBe(false);
    // T13198: a check that only splits Windows from POSIX, a runner.os cache
    // key and a comment do not touch macOS behaviour that Linux misses.
    for (const line of [
      "+  if (process.platform === 'win32') {",
      "-const posix = process.platform !== 'win32';",
      "+  const bin = os.platform() === 'win32' ? 'vitest.cmd' : 'vitest';",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally
      "+          key: ${{ runner.os }}-pnpm-store-${{ hashFiles('**/pnpm-lock.yaml') }}",
      '+        # Measured: `Unit Tests (macos-latest, shard 1)` took 33 min',
      "+  // on 'darwin' the realpath differs",
      "+        if: runner.os == 'Windows'",
      "-   * macOS (process.platform === 'darwin') resolves /var",
    ]) {
      expect(detectDarwin(['packages/core/src/x.ts'], patch(line)).darwin, line).toBe(false);
    }
    // An unchanged context line with a platform check is not a change to it.
    expect(
      detectDarwin(['packages/core/src/x.ts'], " if (process.platform === 'darwin') {}\n").darwin,
    ).toBe(false);
  });
});

describe('touchesMacos (T13198)', () => {
  it('names macOS, or a platform check that is not only a win32 comparison', () => {
    expect(touchesMacos("if (os.type() === 'Darwin') {")).toBe(true);
    expect(touchesMacos("platform: 'darwin',")).toBe(true);
    expect(touchesMacos('#[cfg(target_os = "macos")]')).toBe(true);
    expect(touchesMacos("if (process.platform === 'win32') {")).toBe(false);
    expect(touchesMacos("process.platform === 'win32' || process.platform === 'darwin'")).toBe(
      true,
    );
    expect(touchesMacos('const p = os.platform();')).toBe(true);
    // A lower-case word `darwin` outside a quoted literal is not a macOS reference.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally
    expect(touchesMacos('darwin: ${{ steps.platform.outputs.darwin }}')).toBe(false);
  });

  it('macos-main.yml is not darwin-specific: a pull request does not run it', () => {
    const patch = [
      'diff --git a/.github/workflows/macos-main.yml b/.github/workflows/macos-main.yml',
      '--- a/.github/workflows/macos-main.yml',
      '+++ b/.github/workflows/macos-main.yml',
      '@@ -1 +1 @@',
      '+    runs-on: macos-latest',
    ].join('\n');
    expect(detectDarwin(['.github/workflows/macos-main.yml'], patch).darwin).toBe(false);
    // The same line in ci.yml still turns macOS on.
    const ci = patch.replaceAll('macos-main.yml', 'ci.yml');
    expect(detectDarwin(['.github/workflows/ci.yml'], ci).darwin).toBe(true);
  });
});

describe('the script on a real diff', () => {
  let dir;
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ci-platform-matrix-'));
    git('init', '-q', '--initial-branch=main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('config', 'commit.gpgsign', 'false');
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(path.join(dir, 'notes.md'), "Use 'darwin' builds.\n");
    git('add', '.');
    git('commit', '-q', '-m', 'seed');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run(event, labels) {
    const out = path.join(dir, 'out');
    writeFileSync(out, '');
    const r = spawnSync(process.execPath, [SCRIPT, event, 'HEAD^1', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: out, PR_LABELS: labels ?? '[]' },
    });
    expect(r.status).toBe(0);
    const outputs = Object.fromEntries(
      readFileSync(out, 'utf8')
        .trim()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    return { ...outputs, stdout: r.stdout };
  }

  it('a darwin-specific pull request runs macOS and asks for the label (D11238)', () => {
    writeFileSync(path.join(dir, 'notes.md'), "Use 'darwin' builds. Really 'darwin'.\n");
    git('commit', '-q', '-am', 'docs');
    const docs = run('pull_request');
    expect(docs.darwin).toBe('false');
    expect(docs.add_macos_label).toBe('false');
    expect(JSON.parse(docs.build_os)).toEqual(['ubuntu-latest']);

    writeFileSync(
      path.join(dir, 'src/a.ts'),
      "export const a = process.platform === 'darwin' ? 2 : 1;\n",
    );
    git('commit', '-q', '-am', 'platform');
    const out = run('pull_request');
    expect(out.darwin).toBe('true');
    expect(out.add_macos_label).toBe('true');
    expect(JSON.parse(out.build_os)).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(JSON.parse(out.test_matrix)).toHaveLength(LINUX_SHARDS);
    expect(JSON.parse(out.macos_test_matrix)).toHaveLength(MACOS_PR_SHARDS);
    expect(JSON.parse(out.node_versions)).toEqual([NODE_FLOOR]);
    expect(out.stdout).toContain(`CI adds the '${MACOS_LABEL}' label`);
    // Already labelled: macOS runs, nothing is added.
    expect(run('pull_request', '["macos"]').add_macos_label).toBe('false');
  });

  it('keeps both type checks on push and reserves the second unit sweep for nightly CI (T15792)', () => {
    const push = run('push');
    const nightly = run('schedule');
    expect(JSON.parse(push.build_os)).toEqual(['ubuntu-latest']);
    expect(JSON.parse(push.node_versions)).toEqual([NODE_FLOOR, '26']);
    expect(JSON.parse(nightly.node_versions)).toEqual([NODE_FLOOR, '26']);
    const shards = (node) =>
      Array.from({ length: 8 }, (_, i) => ({ os: 'ubuntu-latest', shard: i + 1, total: 8, node }));
    expect(JSON.parse(push.test_matrix)).toEqual(shards(NODE_FLOOR));
    expect(JSON.parse(nightly.test_matrix)).toEqual([...shards(NODE_FLOOR), ...shards('26')]);
  });

  it('the macos label turns the macOS legs on for a pull request, whatever it changes', () => {
    writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\n');
    git('commit', '-q', '-am', 'not darwin');
    const out = run('pull_request', '["macos"]');
    expect(out.darwin).toBe('false');
    expect(JSON.parse(out.build_os)).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(JSON.parse(out.test_matrix)).toHaveLength(LINUX_SHARDS);
    expect(JSON.parse(out.macos_test_matrix)).toHaveLength(MACOS_PR_SHARDS);
    expect(out.add_macos_label).toBe('false');
    expect(out.stdout).not.toContain('::notice');
    // A label on a push event means nothing.
    expect(JSON.parse(run('push', '["macos"]').build_os)).toEqual(['ubuntu-latest']);
  });

  it('looks only inside the given directories (T16537)', () => {
    const inside = (...roots) => {
      const code = `import { darwinChange } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
        console.log(darwinChange('HEAD^1', 'HEAD', ${JSON.stringify(roots)}).darwin);`;
      const args = ['--input-type=module', '-e', code];
      return execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8' }).trim();
    };
    const commit = (file, text) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
      git('add', '.');
      git('commit', '-q', '-m', file);
    };
    commit('scripts/__tests__/macos-main-fresh.test.mjs', "it('darwin');\n");
    expect(inside()).toBe('true');
    expect(inside('packages', 'crates')).toBe('false');
    commit('packages/core/src/deep/a.ts', "export const a = process.platform === 'darwin';\n");
    expect(inside('packages', 'crates')).toBe('true');
    commit('crates/x/src/macos.rs', 'fn a() {}\n');
    expect(inside('packages', 'crates')).toBe('true');
  });

  it('a diff that cannot be read counts as darwin-specific, so macOS runs (the safe direction)', () => {
    const out = path.join(dir, 'out');
    writeFileSync(out, '');
    spawnSync(process.execPath, [SCRIPT, 'pull_request', 'no-such-ref', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: out, PR_LABELS: '[]' },
    });
    const text = readFileSync(out, 'utf8');
    expect(text).toContain('darwin=true');
    expect(text).toContain('build_os=["ubuntu-latest","macos-latest"]');
    expect(text).toContain('add_macos_label=true');
  });
});

describe('ci.yml wiring (T13143)', () => {
  const ci = parseYaml(readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));

  it('the changes job decides the platforms, and every OS-matrixed job reads its answer', () => {
    const step = ci.jobs.changes.steps.find((s) => s.id === 'platform');
    expect(step.run).toContain('node scripts/ci-platform-matrix.mjs');
    // T14367: the pull request's labels reach the script (live, payload fallback).
    expect(step.run).toContain('export PR_LABELS');
    expect(step.run).toContain('/labels');
    expect(step.env.PAYLOAD_LABELS).toContain('github.event.pull_request.labels.*.name');
    // D11238: the darwin decision adds the label through the issues API.
    const add = ci.jobs.changes.steps.find((s) => s.name?.startsWith('Add the macos label'));
    expect(add.if).toBe("steps.platform.outputs.add_macos_label == 'true'");
    expect(add.run).toContain('labels[]=macos');
    expect(ci.jobs.changes.permissions['pull-requests']).toBe('write');
    expect(ci.jobs.changes.permissions.issues).toBe('write');
    for (const key of ['darwin', 'build_os', 'test_matrix', 'macos_test_matrix', 'node_versions']) {
      expect(ci.jobs.changes.outputs[key]).toContain(`steps.platform.outputs.${key}`);
    }
    // T16241: no Linux job waits for a macOS build.
    const { build, 'build-macos': macosBuild } = ci.jobs;
    expect(build.strategy.matrix.os).toEqual(['ubuntu-latest']);
    expect(macosBuild.strategy.matrix.os).toEqual(['macos-latest']);
    expect(macosBuild.steps).toEqual(build.steps);
    // T16428: a draft that changes session reads builds on Linux only.
    const draftGate = "needs.changes.outputs.draft != 'true'";
    const linuxIf = build.if.replace(
      `(${draftGate} || needs.changes.outputs.session_draft == 'true')`,
      draftGate,
    );
    expect(linuxIf).not.toBe(build.if);
    expect(macosBuild.if).toBe(
      `${linuxIf} && contains(fromJson(needs.changes.outputs.build_os), 'macos-latest')`,
    );
    const waiting = Object.entries(ci.jobs).filter(([, job]) => job.needs?.includes('build-macos'));
    // T16270: stop-failed-main-late waits for every late job so that it can stop a failed main run.
    expect(waiting.map(([id]) => id)).toEqual(['unit-tests-macos', 'stop-failed-main-late', 'ci']);
    // T15793: Linux verifies the shared build. Only the selected macOS leg
    // still needs an independent cold build.
    const verify = ci.jobs['build-verify'];
    expect(verify['runs-on']).toBe('macos-latest');
    expect(verify.if).toContain(
      "contains(fromJson(needs.changes.outputs.build_os), 'macos-latest')",
    );
    expect(verify.if).toContain("needs.changes.outputs.code == 'true'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in ci.yml
    const testMatrix = '${{ fromJson(needs.changes.outputs.test_matrix) }}';
    expect(ci.jobs['unit-tests'].strategy.matrix.include).toBe(testMatrix);
  });

  it('at most three macOS shards run at once, Linux shards four at a time only on a PR of its own (T16231, T16399)', () => {
    const linux = ci.jobs['unit-tests'];
    const macos = ci.jobs['unit-tests-macos'];
    const single =
      "github.event_name == 'pull_request' && !startsWith(github.head_ref, 'train/') && !startsWith(github.head_ref, 'release/')";
    expect(linux.strategy['max-parallel']).toBe(`\${{ ${single} && 4 || 256 }}`);
    // There the first failed shard stops the others; joint, release, nightly and rerun shards finish.
    expect(linux.strategy['fail-fast']).toContain(`|| (${single} && github.run_attempt == '1')`);
    expect(macos.strategy).toEqual({
      'max-parallel': 3,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in ci.yml
      matrix: { include: '${{ fromJson(needs.changes.outputs.macos_test_matrix) }}' },
      'fail-fast': false,
    });
    // An empty matrix fails the job, so it must skip when macOS is not selected.
    expect(macos.if).toBe(
      `${linux.if} && contains(fromJson(needs.changes.outputs.build_os), 'macos-latest')`,
    );
    for (const key of ['runs-on', 'timeout-minutes', 'steps'])
      expect(macos[key], key).toEqual(linux[key]);
    expect(linux.needs).toEqual(['biome', 'changes', 'build']);
    expect(macos.needs).toEqual(['biome', 'changes', 'build-macos']);
    expect(ci.jobs.ci.needs).toContain('unit-tests-macos');
  });

  it('a skipped macOS job never reads as an untested "Unit Tests" job (T16231)', () => {
    // Release preflight, release-prepare.yml and `evidence.ciChecks.jobs.tests` pick jobs by
    // this prefix and refuse a skipped one. macOS is skipped on every push and most PRs.
    const named = Object.entries(ci.jobs).filter(([, job]) => /^Unit Tests/.test(job.name ?? ''));
    expect(named.map(([id]) => id)).toEqual(['unit-tests']);
  });

  it('Type Check and the unit shards run on the matrix Node; the floor keeps its job names (T14055)', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in ci.yml
    const nodeVersions = '${{ fromJson(needs.changes.outputs.node_versions) }}';
    expect(ci.jobs.typecheck.strategy.matrix.node).toBe(nodeVersions);
    const setupNode = (job) =>
      ci.jobs[job].steps.find((s) => s.uses?.startsWith('actions/setup-node'))?.with?.[
        'node-version'
      ];
    for (const job of ['typecheck', 'unit-tests']) {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in ci.yml
      expect(setupNode(job), job).toBe('${{ matrix.node }}');
    }
    // The floor's names are unchanged (evidence.ciChecks.jobs matches `Type Check`).
    expect(ci.jobs.typecheck.name).toContain(`matrix.node != '${NODE_FLOOR}'`);
    expect(ci.jobs['unit-tests'].name).toContain(`matrix.node != '${NODE_FLOOR}'`);
    // One flaky report per job: the Node version is part of the artifact name.
    const upload = ci.jobs['unit-tests'].steps.find((s) => s.name?.startsWith('Upload flaky'));
    expect(upload.with.name).toContain('matrix.node');
    // Both matrices are required through the CI aggregate.
    expect(ci.jobs.ci.needs).toEqual(
      expect.arrayContaining(['typecheck', 'unit-tests', 'biome', 'contracts-dep-lint']),
    );
  });

  it('the unit tests shard by the matrix total, not a fixed count', () => {
    const run = ci.jobs['unit-tests'].steps.find((s) =>
      String(s.name).startsWith('Run unit tests'),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, matched literally in ci.yml
    expect(run.run).toContain('--shard=${{ matrix.shard }}/${{ matrix.total }}');
    expect(JSON.stringify(ci)).not.toMatch(/matrix\.shard \}\}\/4/);
  });

  it('keeps the existing step and job timeout ceilings on each platform', () => {
    const job = ci.jobs['unit-tests'];
    const step = job.steps.find((s) => s.name?.startsWith('Run unit tests'));
    const pr = "${{ matrix.os == 'macos-latest' && github.event_name == 'pull_request' && ";
    expect(job['timeout-minutes']).toBe(pr + '90 || 55 }}');
    expect(step['timeout-minutes']).toBe(pr + '85 || 45 }}');
  });

  it('shares one timing snapshot per OS across all shards (T12768)', () => {
    const steps = ci.jobs.changes.steps;
    const fetch = steps.find((s) => s.run?.includes('ci-duration-shards.mjs'));
    expect(fetch.run).toContain('fetch --out "$RUNNER_TEMP/shard-timings/ubuntu-latest.json"');
    expect(fetch.run).toContain(
      'fetch --macos --out "$RUNNER_TEMP/shard-timings/macos-latest.json"',
    );
    expect(fetch.env.MACOS).toContain(
      "contains(fromJSON(steps.platform.outputs.build_os), 'macos-latest')",
    );
    const upload = steps.find((s) => s.with?.name === 'shard-timings');
    expect(upload.with.path).toMatch(/\/shard-timings$/);
    const run = ci.jobs['unit-tests'].steps.find((s) => s.name?.startsWith('Run unit tests'));
    expect(run.env.VITEST_SHARD_TIMINGS).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
      '${{ runner.temp }}/shard-timings/${{ matrix.os }}.json',
    );
  });
});

describe('macos-main.yml scheduled validation (T15791)', () => {
  const read = (p) => readFileSync(path.join(REPO_ROOT, p), 'utf8');
  const wf = parseYaml(read('.github/workflows/macos-main.yml'));
  const ci = parseYaml(read('.github/workflows/ci.yml'));

  it('runs only once a night and on demand (T16445)', () => {
    expect(wf.on).toEqual({
      schedule: [{ cron: '41 7 * * *' }],
      workflow_dispatch: null,
    });
    // T16537: main and release tags share one group; only a joint branch replaces its own run.
    const joint = "startsWith(github.ref, 'refs/heads/train/')";
    const own = `(${joint} || contains(github.ref, '-rc.candidate.'))`;
    expect(wf.concurrency).toEqual({
      group: `macos-main\${{ ${own} && format('-{0}', github.ref) || '' }}`,
      'cancel-in-progress': `\${{ ${joint} }}`,
    });
    expect(platformMatrix('schedule', true).buildOs).toEqual(['ubuntu-latest']);
  });

  it('files a macos-regression issue when a main run fails (T14104)', () => {
    const job = wf.jobs['file-regression'];
    expect(job.needs).toEqual(['build', 'unit-tests']);
    expect(job.if).toBe("failure() && github.ref == 'refs/heads/main'");
    expect(job.permissions).toEqual({ actions: 'read', issues: 'write' });
    const script = job.steps[0].run;
    expect(script).toContain('--label macos-regression --state open');
    expect(script).toContain('gh issue comment');
    expect(script).toContain('gh issue create');
  });

  it(`shards ${MACOS_SHARDS} ways on macOS on the Node floor and ci.yml's pnpm pin`, () => {
    const tests = wf.jobs['unit-tests'];
    expect(tests['runs-on']).toBe('macos-latest');
    expect(tests.strategy.matrix.shard).toEqual(
      Array.from({ length: MACOS_SHARDS }, (_, i) => i + 1),
    );
    const run = tests.steps.find((s) => String(s.name).startsWith('Run unit tests'));
    expect(run.run).toContain(`/${MACOS_SHARDS} --retry=2`);
    // T16537: the build job ends by counting the machines; without an answer, three.
    expect(tests.strategy['max-parallel']).toContain(
      "fromJSON(needs.build.outputs.machines || '3')",
    );
    expect(wf.jobs.build.outputs.machines).toContain('steps.machines.outputs.machines');
    const count = wf.jobs.build.steps.at(-1);
    expect(count.id).toBe('machines');
    expect(count.run).toBe('node scripts/macos-main-fresh.mjs --machines');
    const pin = (steps, action, key) => steps.find((s) => s.uses?.startsWith(action))?.with?.[key];
    // T14055: ci.yml's unit shards read the matrix Node; macOS runs the floor.
    expect(pin(tests.steps, 'actions/setup-node', 'node-version')).toBe(NODE_FLOOR);
    for (const [action, key] of [
      ['actions/setup-node', 'node-version'],
      ['pnpm/action-setup', 'version'],
    ]) {
      if (key === 'version') {
        expect(pin(tests.steps, action, key), action).toBe(
          pin(ci.jobs['unit-tests'].steps, action, key),
        );
      }
      expect(pin(wf.jobs.build.steps, action, key), action).toBe(
        pin(ci.jobs.build.steps, action, key),
      );
    }
  });

  it('fetches once in the shared build and saves measured macOS timings for the next run', () => {
    const build = wf.jobs.build;
    expect(build.permissions.actions).toBe('read');
    const fetch = build.steps.find((s) => s.run?.includes('ci-duration-shards.mjs'));
    expect(fetch.run).toContain(
      'fetch --macos --out "$RUNNER_TEMP/build-output/shard-timings.json"',
    );
    const upload = build.steps.find((s) => s.with?.name === 'build-output-macos-main');
    expect(upload.with.path).toMatch(/\/build-output$/);
    const job = wf.jobs['unit-tests'];
    const run = job.steps.find((s) => s.name?.startsWith('Run unit tests'));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    expect(run.env.VITEST_SHARD_TIMINGS).toBe('${{ runner.temp }}/build-output/shard-timings.json');
    expect(run.run).toContain('--timings "$RUNNER_TEMP/test-timings.json"');
    const timings = job.steps.find((s) => s.with?.name?.startsWith('test-timings-'));
    expect(timings.if).toBe('always()');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    expect(timings.with.name).toBe('test-timings-macos-latest-${{ matrix.shard }}');
    expect(timings.with.path).toMatch(/\/test-timings\.json$/);
    expect(run['timeout-minutes']).toBe(45);
    expect(job['timeout-minutes']).toBe(55);
  });

  it('keeps required checks and PR evidence independent of the macOS schedule', () => {
    expect(ci.jobs.ci.needs).toEqual(
      expect.arrayContaining(['contracts-dep-lint', 'biome', 'typecheck', 'unit-tests']),
    );
    expect(ci.jobs['contracts-dep-lint'].name).toBe('Contracts Dep Lint');
    expect(ci.jobs.biome.name).toBe('Lint & Format');
    expect(ci.jobs.typecheck.name).toMatch(/^Type Check/);
    expect(ci.jobs['unit-tests'].name).toMatch(/^Unit Tests/);
  });

  it('keeps the release branch macOS prebuild independent of main pushes', () => {
    const prepare = parseYaml(read('.github/workflows/release-prepare.yml'));
    const prebuild = parseYaml(read('.github/workflows/worktree-napi-prebuild.yml'));
    const dispatch = prepare.jobs.prepare.steps.find(
      (s) => s.name === 'Trigger CI for the bump-PR',
    );
    expect(dispatch.run).toContain('gh workflow run worktree-napi-prebuild.yml --ref "$BRANCH"');
    expect(prebuild.on).toHaveProperty('workflow_dispatch');
    expect(prebuild.jobs.build.strategy.matrix.include).toContainEqual(
      expect.objectContaining({ triple: 'darwin-arm64', runner: expect.stringMatching(/^macos-/) }),
    );
  });
});

describe('Build & Verify timeout (T13205)', () => {
  const ci = parseYaml(readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));

  it('keeps the independent macOS cold build at 20 minutes', () => {
    expect(ci.jobs['build-verify']['timeout-minutes']).toBe(20);
  });
});
