/**
 * T15072: on a POSIX install, an exec of `cleo` runs the CLI in ONE node
 * process (bin/launcher.sh passes the heap cap), and a heap abort is still the
 * E_CLI_ABORTED envelope with exit 1.
 *
 * @task T15072
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DASH_SHEBANG,
  installLauncher,
  NODE_SHEBANG,
  SH_SHEBANG,
} from '../../../bin/install-launcher.js';

const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../bin');
const posix = process.platform !== 'win32';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** An installed package whose "CLI" is the given script; returns its bin/cleo.js. */
function installedPkg(cliSource: string, heapMb = 512): string {
  dir = mkdtempSync(join(tmpdir(), 'cleo-t15072-'));
  const pkg = join(dir, 'node_modules', '@cleocode', 'cleo');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  mkdirSync(join(pkg, 'dist', 'cli'), { recursive: true });
  for (const f of [
    'cleo.js',
    'heap-cap.js',
    'launcher.sh',
    'install-launcher.js',
    'warm-commands.js',
  ]) {
    copyFileSync(join(BIN_DIR, f), join(pkg, 'bin', f));
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(pkg, 'dist', 'cli', 'index.js'), cliSource);
  expect(installLauncher(pkg, { platform: 'linux', heapMb })).toMatchObject({ installed: true });
  return join(pkg, 'bin', 'cleo.js');
}

/** The test env: our node first on PATH, no inherited heap settings. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
  };
  delete e.NODE_OPTIONS;
  delete e.CLEO_MAX_OLD_SPACE_MB;
  return { ...e, ...extra };
}

/** Exec the installed bin the way a shell runs `cleo`: through its shebang. */
function exec(bin: string, args: string[], extra: Record<string, string> = {}, input?: string) {
  return spawnSync(bin, args, { env: env(extra), encoding: 'utf8', input, timeout: 30_000 });
}

// The parent's executable. On Linux `ps -o comm=` reads /proc/<pid>/comm, the
// main THREAD name, which Node sets to "MainThread"; /proc/<pid>/exe is the binary.
const REPORT_PROCESS =
  "import { execFileSync } from 'node:child_process';\n" +
  "import { readlinkSync } from 'node:fs';\n" +
  "const parent = process.platform === 'linux'\n" +
  "  ? readlinkSync('/proc/' + process.ppid + '/exe')\n" +
  "  : execFileSync('ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8' }).trim();\n" +
  'process.stdout.write(JSON.stringify({ execArgv: process.execArgv, parent }));\n';

describe.runIf(posix)('installed launcher (T15072)', () => {
  it('installs a matching bundled client and drops it if the binary disappears', () => {
    const bin = installedPkg("process.stdout.write('node');");
    const pkg = dirname(dirname(bin));
    copyFileSync(join(BIN_DIR, 'warm-client.js'), join(pkg, 'bin', 'warm-client.js'));
    const native = join(pkg, 'bin', 'native', `warm-linux-${process.arch}`);
    mkdirSync(native, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', version: '1' }));
    writeFileSync(
      join(native, 'cleo-warm'),
      `#!/bin/sh
if [ "$1" = --version ]; then echo '{"data":{"version":"1"}}'; else echo native; fi
`,
    );
    installLauncher(pkg, { platform: 'linux' });
    expect(exec(bin, ['list'], { CLEO_WARM: '1', CLEO_WARM_AUTOSTART: '0' }).stdout).toBe(
      'native\n',
    );
    expect(exec(bin, ['list'], { CLEO_WARM: '0' }).stdout).toBe('node');
    // ADR-101 Stage 1: `show` routes through the native front door even when CLEO_WARM=0 and CI=true,
    // and falls back to Node when CLEO_NATIVE=0 (with CLEO_WARM=0).
    expect(exec(bin, ['show', 'T1'], { CLEO_WARM: '0', CI: 'true' }).stdout).toBe('native\n');
    expect(exec(bin, ['show', 'T1'], { CLEO_WARM: '0', CLEO_NATIVE: '0' }).stdout).toBe('node');
    // T15801: `session status` routes through the native front door unless CLEO_NATIVE=0;
    // other session subcommands stay on the Node path when warm is off.
    expect(exec(bin, ['session', 'status'], { CLEO_WARM: '0', CI: 'true' }).stdout).toBe(
      'native\n',
    );
    expect(exec(bin, ['session', 'status'], { CLEO_WARM: '0', CLEO_NATIVE: '0' }).stdout).toBe(
      'node',
    );
    expect(exec(bin, ['session', 'list'], { CLEO_WARM: '0' }).stdout).toBe('node');
    // T15742: `hook stop` routes through the native front door unless CLEO_NATIVE=0;
    // other hooks stay on the Node path directly (bin/cleo.js loads dist/cli/hook-entry.js).
    writeFileSync(
      join(pkg, 'dist', 'cli', 'hook-entry.js'),
      "export function runHookCli() { process.stdout.write('hook-node'); return 0; }\n",
    );
    expect(exec(bin, ['hook', 'stop'], { CLEO_WARM: '0', CI: 'true' }).stdout).toBe('native\n');
    expect(exec(bin, ['hook', 'stop'], { CLEO_WARM: '0', CLEO_NATIVE: '0' }).stdout).toBe(
      'hook-node',
    );
    expect(exec(bin, ['hook', 'heavy-command'], { CLEO_WARM: '0' }).stdout).toBe('hook-node');
    expect(exec(bin, ['add'], { CLEO_WARM: '1' }).stdout).toBe('node');
    // Unloadable / broken binary fails the probe and is dropped so Node handles everything.
    writeFileSync(join(native, 'cleo-warm'), 'NOT_AN_EXECUTABLE_BINARY');
    installLauncher(pkg, { platform: 'linux' });
    expect(exec(bin, ['show', 'T1'], { CLEO_WARM: '0' }).stdout).toBe('node');
    rmSync(join(native, 'cleo-warm'));
    installLauncher(pkg, { platform: 'linux' });
    expect(exec(bin, ['list'], { CLEO_WARM: '1', CLEO_WARM_AUTOSTART: '0' }).stdout).toBe('node');
  });

  it('runs a store command in exactly one node process, under the install-time cap', () => {
    const run = exec(installedPkg(REPORT_PROCESS), ['show', 'T1']);
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout) as { execArgv: string[]; parent: string };
    expect(report.execArgv).toContain('--max-old-space-size=512');
    // The CLI's parent is the sh launcher, not a second node.
    expect(basename(report.parent)).not.toMatch(/node/);
  });

  it('reports a heap abort as the E_CLI_ABORTED envelope with exit 1, not SIGABRT / 134', () => {
    const run = exec(installedPkg("process.kill(process.pid, 'SIGABRT');\n"), ['show', 'T1']);
    expect(run.signal).toBeNull();
    expect(run.status).toBe(1);
    const envelope = JSON.parse(run.stdout.trim().split('\n').pop() as string);
    expect(envelope).toMatchObject({
      success: false,
      error: { code: 1, codeName: 'E_CLI_ABORTED', retryable: false },
    });
    expect(envelope.error.message).toContain('512 MB');
    expect(envelope.error.message).toContain('"Reached heap limit"');
    expect(envelope.error.fix).toContain('"cleo doctor"');
    // Only our line: no shell job notice ("Abort trap: 6") ahead of it.
    expect(run.stderr.trim().startsWith('cleo: E_CLI_ABORTED:')).toBe(true);
  });

  it.each([
    ['--field', '/data/task/title'],
    ['--field=/data/task/title'],
    ['--output', 'id'],
    ['--output=silent'],
  ])('leaves stdout empty on an abort when a scalar form was asked for: %s %s (T16627)', (...form) => {
    const run = exec(installedPkg("process.kill(process.pid, 'SIGABRT');\n"), [
      'show',
      'T1',
      ...form,
    ]);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(JSON.parse(run.stderr.split('\n')[0] as string).error.codeName).toBe('E_CLI_ABORTED');
  });

  it('turns a real V8 heap-limit abort into the envelope (CLEO_MAX_OLD_SPACE_MB override)', () => {
    const bin = installedPkg(
      'const keep = [];\nfor (;;) keep.push(new Array(1e5).fill(keep.length));\n',
    );
    const run = exec(bin, ['show', 'T1'], { CLEO_MAX_OLD_SPACE_MB: '32' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('heap');
    const envelope = JSON.parse(run.stdout.trim().split('\n').pop() as string);
    expect(envelope.error).toMatchObject({ codeName: 'E_CLI_ABORTED' });
    expect(envelope.error.message).toContain('32 MB');
  });

  it("keeps an operator's NODE_OPTIONS cap, never lowering it", () => {
    const run = exec(installedPkg(REPORT_PROCESS), ['show', 'T1'], {
      NODE_OPTIONS: '--max-old-space-size=4096',
    });
    expect(run.status).toBe(0);
    expect((JSON.parse(run.stdout) as { execArgv: string[] }).execArgv).toContain(
      '--max-old-space-size=4096',
    );
  });

  it('passes stdin, arguments and the exit code through', () => {
    const bin = installedPkg(
      "import { readFileSync } from 'node:fs';\n" +
        "process.stdout.write(readFileSync(0, 'utf8') + '|' + process.argv.slice(2).join(','));\n" +
        'process.exitCode = 7;\n',
    );
    const run = exec(bin, ['add', 'a b'], {}, 'from-stdin');
    expect(run.stdout).toBe('from-stdin|add,a b');
    expect(run.status).toBe(7);
  });

  it('forwards SIGTERM, so the CLI never outlives the launcher', async () => {
    const bin = installedPkg(
      "process.stdout.write(String(process.pid) + '\\n');\nsetInterval(() => {}, 1000);\n",
    );
    const child = spawn(bin, ['show', 'T1'], { env: env() });
    const cliPid = await new Promise<number>((done) =>
      child.stdout.once('data', (b: Buffer) => done(Number(String(b).trim()))),
    );
    const closed = new Promise<NodeJS.Signals | null>((done) =>
      child.on('close', (_c, s) => done(s)),
    );
    child.kill('SIGTERM');
    expect(await closed).toBe('SIGTERM');
    expect(() => process.kill(cliPid, 0)).toThrow();
  });

  it('a moved or copied install still runs in one node process (package dir found from $0)', () => {
    installedPkg(REPORT_PROCESS);
    const moved = mkdtempSync(join(tmpdir(), 'cleo-t15072-moved-'));
    try {
      cpSync(join(dir as string, 'node_modules'), join(moved, 'node_modules'), { recursive: true });
      rmSync(dir as string, { recursive: true, force: true });
      const run = exec(join(moved, 'node_modules', '@cleocode', 'cleo', 'bin', 'cleo.js'), [
        'show',
      ]);
      expect(run.stderr).toBe('');
      expect(run.status).toBe(0);
      const report = JSON.parse(run.stdout) as { execArgv: string[]; parent: string };
      expect(report.execArgv).toContain('--max-old-space-size=512');
      expect(basename(report.parent)).not.toMatch(/node/);
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it('follows an npm-style relative bin symlink to the package', () => {
    installedPkg(REPORT_PROCESS);
    const binDir = join(dir as string, 'node_modules', '.bin');
    mkdirSync(binDir);
    symlinkSync('../@cleocode/cleo/bin/cleo.js', join(binDir, 'cleo'));
    const run = exec(join(binDir, 'cleo'), ['show']);
    expect(run.status).toBe(0);
    expect(basename((JSON.parse(run.stdout) as { parent: string }).parent)).not.toMatch(/node/);
  });

  it('falls back to the two-process shim when launcher.sh is missing, never failing to start', () => {
    const bin = installedPkg(REPORT_PROCESS);
    rmSync(join(dirname(bin), 'launcher.sh'));
    const run = exec(bin, ['show']);
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout) as { execArgv: string[]; parent: string };
    // The JS shim re-exec: the CLI's parent is node, and it still carries a cap.
    expect(basename(report.parent)).toMatch(/node/);
    expect(report.execArgv.some((a) => a.startsWith('--max-old-space-size='))).toBe(true);
  });

  it('stops a symlink cycle after 40 hops and falls back to exec node "$0"', () => {
    const bin = installedPkg('');
    const root = dir as string;
    // A cycle the kernel never execs: run the prelude line with $0 set to it.
    symlinkSync(join(root, 'loop-b'), join(root, 'loop-a'));
    symlinkSync(join(root, 'loop-a'), join(root, 'loop-b'));
    const fakeBin = join(root, 'fake-bin');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'node'), '#!/bin/sh\necho "fallback:$1"\n', { mode: 0o755 });
    const prelude = readFileSync(bin, 'utf8').split('\n')[1] as string;
    const run = spawnSync('sh', ['-c', prelude, join(root, 'loop-a')], {
      env: { ...env(), PATH: fakeBin + delimiter + (process.env.PATH ?? '') },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(run.error).toBeUndefined();
    expect(run.stdout.trim()).toBe('fallback:' + join(root, 'loop-a'));
  });

  it('leaves an exported p or l untouched for the CLI (prelude variables are namespaced)', () => {
    installedPkg(
      'process.stdout.write(JSON.stringify([process.env.p, process.env.l, process.env.__cleo_p]));\n',
    );
    const binDir = join(dir as string, 'node_modules', '.bin');
    mkdirSync(binDir);
    symlinkSync('../@cleocode/cleo/bin/cleo.js', join(binDir, 'cleo'));
    const run = exec(join(binDir, 'cleo'), ['show'], { p: 'mine-p', l: 'mine-l' });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(['mine-p', 'mine-l', null]);
  });

  it('still runs as JavaScript under node (the prelude is a JS statement)', () => {
    const bin = installedPkg("process.stdout.write('ok');\n");
    const run = spawnSync(process.execPath, [bin, 'show', 'T1'], {
      env: env(),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('ok');
  });
});

describe('installLauncher (T15072)', () => {
  it('rewrites only the first line, and a reinstall replaces its own prelude', () => {
    const bin = installedPkg('', 512);
    const original = readFileSync(join(BIN_DIR, 'cleo.js'), 'utf8').split('\n');
    const once = readFileSync(bin, 'utf8').split('\n');
    expect(once[0]).toBe(SH_SHEBANG);
    expect(once.slice(2)).toEqual(original.slice(1));
    installLauncher(dirname(dirname(bin)), { platform: 'linux', heapMb: 2048 });
    const twice = readFileSync(bin, 'utf8').split('\n');
    expect(twice[1]).toContain('CLEO_LAUNCH_HEAP_MB=2048;');
    expect(twice.slice(2)).toEqual(original.slice(1));
    if (process.platform === 'darwin') {
      installLauncher(dirname(dirname(bin)), { platform: 'darwin', heapMb: 1024 });
      const mac = readFileSync(bin, 'utf8').split('\n');
      expect(mac[0]).toBe(DASH_SHEBANG);
      expect(mac[1]).toContain('CLEO_LAUNCH_HEAP_MB=1024;');
      expect(mac.slice(2)).toEqual(original.slice(1));
    }
  });

  it('never runs on Windows, in a source checkout, or over an unknown shim', () => {
    const bin = installedPkg('', 512);
    const pkg = dirname(dirname(bin));
    expect(installLauncher(pkg, { platform: 'win32' })).toEqual({
      installed: false,
      reason: 'windows',
    });
    expect(installLauncher(resolve(BIN_DIR, '..'), { platform: 'linux' })).toEqual({
      installed: false,
      reason: 'not-installed-copy',
    });
    writeFileSync(bin, '#!/bin/sh\necho custom\n');
    expect(installLauncher(pkg, { platform: 'linux' })).toEqual({
      installed: false,
      reason: 'unexpected-shim',
    });
    expect(readFileSync(join(BIN_DIR, 'cleo.js'), 'utf8').split('\n')[0]).toBe(NODE_SHEBANG);
  });
});
