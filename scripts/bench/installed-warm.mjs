#!/usr/bin/env node
/** Measure the installed native launcher on a disposable, populated store (T15232). */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPublishedPackages } from '../execute-payload.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import { percentile, summarize } from './hot-commands.mjs';

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const median = (values) =>
  percentile(
    values.sort((a, b) => a - b),
    0.5,
  );

/** Pack once on Linux. Every workspace dependency must come from the same revision. */
async function pack(dir, before) {
  const files = {};
  mkdirSync(dir);
  for (const name of await readPublishedPackages()) {
    const cwd = join('packages', name);
    const pkg = json(join(cwd, 'package.json'));
    execFileSync('pnpm', ['pack', '--pack-destination', dir], {
      cwd,
      timeout: 120_000,
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, npm_config_ignore_scripts: 'true' },
    });
    const file = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
    assert.ok(statSync(join(dir, file)).size > 0);
    files[pkg.name] = file;
  }
  const cli = files['@cleocode/cleo'];
  const packedBytes = statSync(join(dir, cli)).size - statSync(join(before, cli)).size;
  assert.ok(packedBytes > 0);
  writeFileSync(join(dir, 'pack.json'), JSON.stringify({ files, packedBytes }));
}

/** An unsuccessful command, malformed envelope or wrong fixture is never a sample. */
function data(stdout) {
  const response = JSON.parse(stdout);
  assert.equal(response.success, true, stdout);
  return response.data;
}

/** Use the installed writer to create one focused and one ready task. */
function seed(run, env) {
  run(['init', '--name', 'warm-benchmark']);
  const session = data(run(['session', 'start', '--scope', 'global', '--name', 'Warm benchmark']));
  assert.match(session.id, /^ses_/);
  env.CLEO_SESSION_ID = session.id;
  function create(args, title) {
    const id = run([
      ...args,
      '--title',
      title,
      '--description',
      `Installed CLI fixture for ${title}`,
      '--acceptance',
      'one|two|three|four|five',
      '--output',
      'id',
    ]).trim();
    assert.match(id, /^T\d+$/);
    return id;
  }
  const saga = create(['saga', 'create'], 'Benchmark program');
  const epic = create(['add', '--type', 'epic', '--parent', saga], 'Benchmark group');
  const add = ['add', '--type', 'task', '--parent', epic];
  const active = create(add, 'Warm fixture');
  const ready = create(add, 'Verify installed package');
  data(run(['start', active]));
  return [
    [['show', active], (out) => assert.equal(data(out).task.id, active)],
    [['find', 'Warm'], (out) => assert.ok(data(out).results.some((t) => t.id === active))],
    [['current'], (out) => assert.equal(data(out).currentTask, active)],
    [['next'], (out) => assert.equal(data(out).suggestions[0].id, ready)],
    [['list'], (out) => assert.ok(data(out).tasks.some((t) => t.id === ready))],
  ];
}

/** Run a command and explicitly assert exit code 0 before returning stdout. */
function runChecked(exe, args, opts) {
  const res = spawnSync(exe, args, opts);
  assert.equal(res.error, undefined, `Failed to spawn ${exe} ${args.join(' ')}: ${res.error}`);
  assert.equal(
    res.status,
    0,
    `Expected exit 0 for ${exe} ${args.join(' ')}, got status=${res.status} signal=${res.signal}\n${res.stderr ?? ''}`,
  );
  return res.stdout;
}

/** Normalize per-call requestId and timestamp so two --version envelopes compare byte-for-byte. */
function normalizeVersionEnvelope(stdout) {
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.success, true, stdout);
  assert.equal(typeof parsed.meta?.requestId, 'string', stdout);
  assert.equal(typeof parsed.meta?.timestamp, 'string', stdout);
  return stdout
    .replace(`"requestId":"${parsed.meta.requestId}"`, '"requestId":"<id>"')
    .replace(`"timestamp":"${parsed.meta.timestamp}"`, '"timestamp":"<ts>"');
}

/** Mirror getWarmSocketPath + getWarmSocketKey in @cleocode/paths (T15741). */
function resolveWarmBenchPaths(cleoHome, env = process.env) {
  const trimmed = cleoHome.length > 1 ? cleoHome.replace(/[\\/]+$/, '') : cleoHome;
  const normalized = trimmed.length > 0 ? trimmed : cleoHome;
  const hash12 = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
  let socket;
  if (process.platform === 'win32') {
    socket = `\\\\.\\pipe\\cleo-w-${hash12}`;
  } else {
    const rawXdg = env.XDG_RUNTIME_DIR;
    if (rawXdg?.startsWith('/')) {
      const xdg = rawXdg.length > 1 ? rawXdg.replace(/\/+$/, '') : rawXdg;
      const candidate = `${xdg}/cleo-w-${hash12}/warm.sock`;
      if (Buffer.byteLength(candidate, 'utf8') < 64) socket = candidate;
    }
    if (!socket) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      const withUid = uid !== undefined ? `/tmp/cleo-w-${uid}-${hash12}/warm.sock` : '';
      socket =
        withUid && Buffer.byteLength(withUid, 'utf8') < 64
          ? withUid
          : `/tmp/cleo-w-${hash12}/warm.sock`;
    }
  }
  const key = createHash('sha256').update(socket, 'utf8').digest('hex').slice(0, 12);
  return { socket, state: join(cleoHome, 'run', `warm-${key}.json`) };
}

/** Ensure any daemon recorded under this temp CLEO_HOME has exited before cleanup. */
async function stopAnyWarmDaemon(root) {
  const runDir = join(root, 'cleo/run');
  if (!existsSync(runDir)) return;
  const stateFiles = readdirSync(runDir)
    .filter((name) => name === 'warm.json' || (name.startsWith('warm-') && name.endsWith('.json')))
    .map((name) => join(runDir, name));
  for (const statePath of stateFiles) {
    let pid;
    try {
      pid = json(statePath).pid;
    } catch {
      continue;
    }
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (!alive()) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    for (let i = 0; i < 100 && alive(); i++) await sleep(50);
    if (alive()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited between check and signal.
      }
      for (let i = 0; i < 40 && alive(); i++) await sleep(50);
    }
  }
}

/** The state file updates just after the exit frame. Wait outside the timed interval. */
async function withDaemon(pkg, options, profile, run) {
  const version = json(join(pkg, 'package.json')).version;
  const { state } = resolveWarmBenchPaths(options.env.CLEO_HOME, options.env);
  const trace = new URL('./installed-warm-profile.mjs', import.meta.url);
  const daemon = spawn(
    process.execPath,
    [...(profile ? ['--import', trace.href] : []), join(pkg, 'bin/warm-daemon.js')],
    { cwd: options.cwd, env: options.env, stdio: 'inherit' },
  );
  const exited = once(daemon, 'exit');
  const closed = once(daemon, 'close');
  let served = 0;
  async function check(count = 0) {
    served += count;
    for (let i = 0; i < 500; i++) {
      assert.equal(daemon.exitCode, null, 'Daemon exited');
      if (existsSync(state)) {
        const s = json(state);
        assert.equal(s.pid, daemon.pid);
        assert.equal(s.version, version);
        if (s.served >= served) return assert.equal(s.served, served);
      }
      await sleep(20);
    }
    assert.fail(`Expected ${served} warm requests`);
  }
  try {
    await check();
    await run(check);
  } finally {
    daemon.kill('SIGTERM');
    const kill = setTimeout(() => {
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    }, 7000);
    const [[code]] = await Promise.all([closed, exited]);
    clearTimeout(kill);
    assert.equal(code, 0, 'Warm daemon shutdown failed');
  }
}

async function benchmark(root, dir, report) {
  const { files, packedBytes } = json(join(dir, 'pack.json'));
  const env = sandboxEnvironment(root);
  const overrides = Object.fromEntries(
    Object.entries(files).map(([name, file]) => [name, `file:${join(dir, file)}`]),
  );
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { '@cleocode/cleo': overrides['@cleocode/cleo'] },
      overrides,
    }),
  );
  execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
    cwd: root,
    env,
    timeout: 300_000,
    stdio: 'inherit',
  });
  const pkg = join(root, 'node_modules/@cleocode/cleo');
  const bin = join(root, 'node_modules/.bin/cleo');
  const { version } = json(join(pkg, 'package.json'));
  assert.equal(version, json('packages/cleo/package.json').version);
  const platforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'];
  const client = (p) =>
    join(pkg, 'bin/native', `warm-${p}`, p.startsWith('win32') ? 'cleo-warm.exe' : 'cleo-warm');
  const sizes = platforms.map((p) => statSync(client(p)).size);
  assert.ok(sizes.every((n) => n > 0));
  const totalNativeUnpacked = sizes.reduce((a, b) => a + b, 0);
  assert.ok(
    totalNativeUnpacked <= 15 * 1024 * 1024,
    `Bundled native binaries exceed 15 MiB unpacked cap: ${totalNativeUnpacked} bytes`,
  );
  assert.deepEqual(
    readFileSync(join(pkg, 'bin/cleo-warm')),
    readFileSync(client(`${process.platform}-${process.arch}`)),
  );
  env.CLEO_NO_UPDATE_NOTICE = '1';
  const options = { cwd: env.CLEO_ROOT, env, encoding: 'utf8', timeout: 15_000 };
  const seedOptions = {
    ...options,
    env: { ...env, CLEO_WARM: '0', CLEO_WARM_AUTOSTART: '0' },
  };
  const reads = seed((args) => {
    seedOptions.env.CLEO_SESSION_ID = env.CLEO_SESSION_ID;
    return runChecked(bin, args, seedOptions);
  }, env);
  // Prove offline native --version is byte-identical to Node's output (modulo requestId/timestamp).
  const versionCheckOpts = {
    ...options,
    env: { ...env, CLEO_EXECUTION_SESSION_ID: 'warm-bench-exec', CLEO_WARM: '0' },
  };
  const nodeVersionOut = runChecked(
    process.execPath,
    [join(pkg, 'bin/cleo.js'), '--version'],
    versionCheckOpts,
  );
  const nativeVersionOut = runChecked(bin, ['--version'], versionCheckOpts);
  assert.equal(
    normalizeVersionEnvelope(nativeVersionOut),
    normalizeVersionEnvelope(nodeVersionOut),
    'Offline native --version output must be byte-identical to Node',
  );
  // Prove cold native `cleo show` (MVI, --full, --field, not-found) is byte-identical to Node.
  const normalizeShowEnvelope = (stdout) =>
    stdout
      .replace(/"requestId":"[^"]+"/g, '"requestId":"<id>"')
      .replace(/"timestamp":"[^"]+"/g, '"timestamp":"<ts>"')
      .replace(/"duration_ms":\d+/g, '"duration_ms":0');
  const showActiveId = reads[0][0][1];
  const cleanNativeEnv = (base) => {
    const out = { ...base };
    delete out.CLEO_ROOT;
    delete out.CLEO_PROJECT_ROOT;
    delete out.CLEO_DIR;
    delete out.CLEO_WORKTREE_ROOT;
    return out;
  };
  const showParityOpts = {
    ...options,
    env: cleanNativeEnv({
      ...env,
      CLEO_EXECUTION_SESSION_ID: 'warm-bench-show-exec',
      CLEO_WARM: '0',
    }),
  };
  for (const args of [
    ['show', showActiveId],
    ['show', showActiveId, '--full'],
    ['show', showActiveId, '--field', '/data/task/title'],
    ['show', showActiveId, '--field', '/data/task/description'],
    ['show', 'T999999'],
  ]) {
    const nodeRes = spawnSync(process.execPath, [join(pkg, 'bin/cleo.js'), ...args], {
      ...showParityOpts,
      env: { ...showParityOpts.env, CLEO_NATIVE: '0' },
    });
    const nativeRes = spawnSync(bin, args, {
      ...showParityOpts,
      env: { ...showParityOpts.env, CLEO_NATIVE: '1' },
    });
    assert.equal(
      nativeRes.status,
      nodeRes.status,
      `Native show exit mismatch for ${args.join(' ')}: native=${nativeRes.status} node=${nodeRes.status}`,
    );
    assert.equal(
      normalizeShowEnvelope(nativeRes.stdout),
      normalizeShowEnvelope(nodeRes.stdout),
      `Native show output must be byte-identical to Node for ${args.join(' ')}`,
    );
  }
  // Let the shell resolve readlink normally, but make an unexpected Node fallback fail.
  writeFileSync(join(root, 'node'), '#!/bin/sh\necho "Unexpected Node fallback" >&2\nexit 91\n', {
    mode: 0o755,
  });
  const nodePath = env.PATH;
  env.PATH = `${root}:${nodePath}`;
  env.CLEO_WARM = '1';
  env.CLEO_WARM_AUTOSTART = '0';
  const help = readFileSync(join(pkg, 'bin/help.txt'), 'utf8');
  assert.match(help, /USAGE cleo/);
  const nativeBin = join(pkg, 'bin/cleo-warm');
  const lines = [
    `## Installed CLI ${version} on ${process.platform}-${process.arch}`,
    '',
    `Launcher \`${bin}\` · Direct binary \`${nativeBin}\` · Node ${process.version} · 10 samples per row`,
    '',
    `Five bundled clients add ${packedBytes} bytes packed and ${sizes.reduce((a, b) => a + b)} bytes unpacked (both archives include offline help).`,
    '',
    '| Command | Launcher p50 (ms) | Direct binary p50 (ms) | Target (ms) |',
    '| --- | ---: | ---: | ---: |',
  ];
  function timeRuns(exe, args, verify, opts = options) {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      const out = runChecked(exe, args, opts);
      samples.push(performance.now() - t);
      verify(out);
    }
    return median(samples);
  }
  const nodeFloor = timeRuns(process.execPath, ['-e', '0'], (out) => assert.equal(out, ''));
  lines.push(`| node -e 0 | ${nodeFloor.toFixed(2)} | — | floor |`);
  function measurePair(args, verify, target) {
    const launcherMs = timeRuns(bin, args, verify);
    const directMs = timeRuns(nativeBin, args, verify);
    lines.push(
      `| cleo ${args.join(' ')} | ${launcherMs.toFixed(2)} | ${directMs.toFixed(2)} | < ${target} |`,
    );
    return launcherMs;
  }
  measurePair(['--version'], (out) => assert.equal(data(out).version, version), 15);
  measurePair(['--help'], (out) => assert.equal(out, help), 15);

  // ADR-101 Stage 1: cold native `cleo show` with zero daemon and fake node (exit 91).
  const [showArgs, verifyShow] = reads[0];
  const nativeOnlyOpts = {
    ...options,
    env: cleanNativeEnv({ ...env, CLEO_WARM: '0', CLEO_WARM_AUTOSTART: '0', CLEO_NATIVE: '1' }),
  };
  const nativeShowLauncherMs = timeRuns(bin, showArgs, verifyShow, nativeOnlyOpts);
  const nativeShowDirectMs = timeRuns(nativeBin, showArgs, verifyShow, nativeOnlyOpts);
  lines.push(
    `| cleo ${showArgs.join(' ')} (cold native) | ${nativeShowLauncherMs.toFixed(2)} | ${nativeShowDirectMs.toFixed(2)} | < 20 |`,
  );

  // T15801: alternate launch order. Only the native path gets the failing node shim.
  const statusNode = {
    ...options,
    env: { ...nativeOnlyOpts.env, PATH: nodePath, CLEO_NATIVE: '0' },
  };
  const statusNative = {
    ...nativeOnlyOpts,
    env: { ...nativeOnlyOpts.env, CLEO_NATIVE_DEBUG: '1' },
  };
  const statusTimes = { node: [], native: [] };
  const statusArgs = ['session', 'status'];
  let expectedStatus;
  for (let i = 0; i < 20; i++) {
    for (const mode of i % 2 ? ['native', 'node'] : ['node', 'native']) {
      const opts = mode === 'node' ? statusNode : statusNative;
      const start = performance.now();
      const stdout = runChecked(bin, statusArgs, opts);
      const elapsed = performance.now() - start;
      const status = data(stdout).session;
      assert.equal(status.session.id, env.CLEO_SESSION_ID);
      assert.equal(status.taskWork.currentTask, showActiveId);
      expectedStatus ??= status;
      assert.deepEqual(status, expectedStatus);
      statusTimes[mode].push(elapsed);
    }
  }
  const nodeStatus = summarize(statusTimes.node);
  const nativeStatus = summarize(statusTimes.native);

  // Warm-daemon benchmark exercises all 5 warm-daemon verbs explicitly (`CLEO_NATIVE=0`).
  const warmDaemonOpts = { ...options, env: { ...env, CLEO_NATIVE: '0' } };
  const slow = [];
  await withDaemon(pkg, warmDaemonOpts, false, async (check) => {
    for (const [args, verify] of reads) {
      verify(runChecked(bin, args, warmDaemonOpts));
      await check(1);
      const launcherSamples = [];
      const directSamples = [];
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        const out = runChecked(bin, args, warmDaemonOpts);
        launcherSamples.push(performance.now() - t);
        verify(out);
      }
      for (let i = 0; i < 10; i++) {
        const t = performance.now();
        const out = runChecked(nativeBin, args, warmDaemonOpts);
        directSamples.push(performance.now() - t);
        verify(out);
      }
      const launcherMs = median(launcherSamples);
      const directMs = median(directSamples);
      lines.push(
        `| cleo ${args.join(' ')} | ${launcherMs.toFixed(2)} | ${directMs.toFixed(2)} | < 30 |`,
      );
      if (launcherMs >= 30) slow.push([args, verify]);
      await check(20);
    }
  });
  lines.push(
    '',
    'All 100 timed reads (50 launcher + 50 direct binary) and five warm-ups reached the same daemon. Timing is advisory.',
    '',
    '### Cold cleo session status (20 pairs, same bound session, daemon disabled)',
    '',
    '| Installed launcher | p50 (ms) | p95 (ms) |',
    '| --- | ---: | ---: |',
    `| Node | ${nodeStatus.p50} | ${nodeStatus.p95} |`,
    `| Native with Node blocked | ${nativeStatus.p50} | ${nativeStatus.p95} |`,
  );
  function publish() {
    const text = lines.join('\n') + '\n';
    process.stdout.write(text);
    appendFileSync(report, text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
    lines.length = 0;
  }
  publish();
  if (slow.length) {
    lines.push(
      '',
      '### Diagnostic rerun (ms)',
      '',
      'Socket connect is a separate probe of the same listener. JSON and SQLite times are inside the daemon.',
      '',
      '| Command | Connect | Daemon total | JSON | SQLite |',
      '| --- | ---: | ---: | ---: | ---: |',
    );
    await withDaemon(pkg, options, true, async (check) => {
      const { socket: path } = resolveWarmBenchPaths(env.CLEO_HOME, env);
      for (const [args, verify] of slow) {
        verify(runChecked(bin, args, options));
        await check(1);
        const times = [];
        for (let i = 0; i < 10; i++) {
          const start = performance.now();
          const socket = connect(path);
          await once(socket, 'connect');
          times.push(performance.now() - start);
          socket.destroy();
          verify(runChecked(bin, args, options));
        }
        await check(10);
        const stats = readFileSync(join(env.CLEO_HOME, 'profile.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .slice(-10)
          .map((line) => JSON.parse(line));
        assert.equal(stats.length, 10);
        const row = [
          times,
          stats.map((s) => s.total),
          stats.map((s) => s.json),
          stats.map((s) => s.sqlite),
        ].map((xs) => median(xs).toFixed(3));
        lines.push(`| ${args[0]} | ${row.join(' | ')} |`);
      }
    });
    publish();
  }
}

const [first, second, third] = process.argv.slice(2);
if (first === '--pack') await pack(resolve(second), resolve(third));
else {
  // Short path for Darwin's 104-byte Unix socket limit.
  assert.ok(first && second, 'Pass the cohort directory and report path');
  const root = realpathSync(mkdtempSync('/tmp/cleo-warm-'));
  try {
    await benchmark(root, resolve(first), second);
  } finally {
    await stopAnyWarmDaemon(root);
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[warm-benchmark] warning: cleanup of ${root} failed: ${message}\n`);
    }
  }
}
