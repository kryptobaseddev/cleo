/**
 * `cleo run --passthrough` end to end (#1777 R7): the compiled CLI with a
 * temp HOME, CLEO_HOME and cwd, and `node -e` / `sh -c` one-liners as the
 * child, never a real tool. stdout must be exactly the child's bytes; cleo
 * run's own words go to stderr, and only when something is out of the
 * ordinary. Skipped without a build (CI restores one before unit tests).
 *
 * @task T12979
 * @epic T12978
 */

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI_DIST = resolve(PKG_ROOT, 'dist', 'cli', 'index.js');
const live = existsSync(CLI_DIST) ? it : it.skip;

let dir: string;
let cleoHome: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-run-passthrough-'));
  cleoHome = join(dir, 'cleo-home');
  mkdirSync(cleoHome);
  mkdirSync(join(dir, 'home'));
});

afterEach(() => {
  const ledgerDir = join(cleoHome, 'admission');
  if (existsSync(ledgerDir)) chmodSync(ledgerDir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

// Root ignores directory permissions: the read-only case cannot be staged.
const asRoot = process.getuid?.() === 0;

/**
 * T14098: the subject here is passthrough bytes, not admission, so the host's
 * pressure must not decide whether the run starts (macOS main CI on d603f57f4
 * deferred a never-paused test run at backoff). The suite's calm fixture
 * (`CLEO_RESOURCE_SAMPLE_FILE`, T14282) stands in for the host; the deferral
 * case below still fills the byte budget.
 */
function cleo(args: readonly string[], input?: string) {
  const r = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: join(dir, 'home'),
      CLEO_HOME: cleoHome,
      TMPDIR: dir,
      CLEO_RESOURCE_SAMPLE_FILE: process.env.CLEO_RESOURCE_SAMPLE_FILE,
    },
    input,
    timeout: 60_000,
  });
  return { stdout: r.stdout, stderr: r.stderr.toString('utf-8'), status: r.status };
}

/** Bytes no text pipeline would leave alone: NUL, high bytes, an escape, CR without LF at the end. */
const BYTES = [0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x7b, 0x7d, 0x0d];

describe('cleo run --passthrough (compiled CLI)', () => {
  live('stdout is byte-identical to the child, with no envelope; stderr passes through', () => {
    const r = cleo([
      'run',
      '--passthrough',
      '--class',
      'test',
      '--',
      process.execPath,
      '-e',
      `process.stdout.write(Buffer.from(${JSON.stringify(BYTES)})); process.stderr.write('child-err\\n')`,
    ]);
    expect(r.status).toBe(0);
    expect(Buffer.compare(r.stdout, Buffer.from(BYTES))).toBe(0);
    expect(r.stderr).toBe('child-err\n'); // quiet: nothing of cleo run's own
  });

  live("the child reads this process's stdin", () => {
    const r = cleo(['run', '--passthrough', '--', 'sh', '-c', 'cat'], 'piped-in');
    expect(r.status).toBe(0);
    expect(r.stdout.toString('utf-8')).toBe('piped-in');
  });

  live(
    'exit codes pass through: the child code, 128+n for a signal, 127 when it cannot start',
    () => {
      const failed = cleo([
        'run',
        '--passthrough',
        '--',
        'sh',
        '-c',
        'printf out; printf "child-err\\n" >&2; exit 3',
      ]);
      expect(failed.status).toBe(3);
      expect(failed.stdout.toString('utf-8')).toBe('out');
      expect(failed.stderr).toContain('child-err');
      expect(failed.stderr).toContain('E_COMMAND_FAILED');

      const killed = cleo(['run', '--passthrough', '--', 'sh', '-c', 'kill -TERM $$']);
      expect(killed.status).toBe(143);
      expect(killed.stdout.length).toBe(0);

      const missing = cleo(['run', '--passthrough', '--', 'cleo-run-no-such-command-x9']);
      expect(missing.status).toBe(127);
      expect(missing.stdout.length).toBe(0);
      expect(missing.stderr).toContain('E_COMMAND_FAILED');
    },
  );

  live('T15326 drains large deferrals on stdout and passthrough stderr before exit 75', () => {
    // A live process that is not an ancestor of the CLI (a sibling, so the run
    // cannot ride its admission) holds the whole machine budget: a newcomer
    // without --wait defers without running.
    const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
      const ledgerDir = join(cleoHome, 'admission');
      mkdirSync(ledgerDir, { recursive: true });
      const now = Date.now();
      const entry = {
        id: 'ahead',
        nonce: 'n',
        pid: holder.pid,
        host: hostname(),
        startedAt: null,
        label: 'run:full-build',
        command: 'turbo run build',
        cwd: dir,
        footprintBytes: 1024 ** 5,
        state: 'admitted',
        enqueuedAtMs: now,
        admittedAtMs: now,
        heartbeatAtMs: now,
        toolGroups: [],
      };
      writeFileSync(
        join(ledgerDir, 'ledger.json'),
        `${JSON.stringify({ version: 1, entries: [entry] })}\n`,
      );
      // Ledger commands are shortened for display. Enlarge the shell-quoted
      // retry alternatives with a harmless positional argument to the child.
      const padding = "'".repeat(32 * 1024);
      const cmd = ['--class', 'full-build', '--', 'sh', '-c', 'touch ran', padding];
      for (const flags of [[], ['--passthrough'], ['--wait', '--timeout', '0.1']]) {
        const r = cleo(['run', ...flags, ...cmd]);
        expect(r.status).toBe(75);
        const passthrough = flags.includes('--passthrough');
        if (passthrough) expect(r.stdout.length).toBe(0);
        const report = passthrough ? r.stderr : r.stdout.toString('utf-8');
        expect(report.length).toBeGreaterThan(256 * 1024);
        expect(report.endsWith('\n')).toBe(true);
        const lines = report.split('\n').filter((line) => line.startsWith('{'));
        expect(lines).toHaveLength(1);
        const envelope = JSON.parse(passthrough ? lines[0] : report);
        expect(envelope.success).toBe(false);
        expect(envelope.error.code).toBe('E_RESOURCE_DEFERRED');
        expect(envelope.error.fix).toBeTruthy();
        expect(envelope.error.details.running[0].command).toBe(entry.command);
      }
      // The child never ran (the envelope's alternatives quote the command, so
      // only a side effect can prove it).
      expect(existsSync(join(dir, 'ran'))).toBe(false);
    } finally {
      holder.kill();
    }
  });

  (asRoot ? it.skip : live)(
    'a home whose admission dir exists but is read-only runs the command ungoverned, not deferred (R8-1)',
    () => {
      // An earlier unsandboxed run created the admission dir…
      expect(cleo(['run', '--passthrough', '--class', 'full-build', '--', 'true']).status).toBe(0);
      const ledgerDir = join(cleoHome, 'admission');
      expect(existsSync(ledgerDir)).toBe(true);
      // …and now the sandbox denies writes to it.
      chmodSync(ledgerDir, 0o555);
      const t0 = Date.now();
      const r = cleo([
        'run',
        '--wait',
        '--timeout',
        '20',
        '--passthrough',
        '--class',
        'full-build',
        '--',
        'sh',
        '-c',
        'echo ran; exit 3',
      ]);
      expect(r.status).toBe(3); // the child's code, not 75 after a 20 s queue
      expect(r.stdout.toString('utf-8')).toBe('ran\n');
      expect(r.stderr).toMatch(/not writable \((EACCES|EPERM)/);
      expect(r.stderr).toContain('running ungoverned');
      // At once: a read-only home never waits out the lock retries.
      expect(Date.now() - t0).toBeLessThan(10_000);
    },
  );

  live('invalid input exits 6 on stderr, nothing on stdout', () => {
    const r = cleo(['run', '--passthrough', '--']);
    expect(r.status).toBe(6);
    expect(r.stdout.length).toBe(0);
    expect(r.stderr).toContain('E_VALIDATION');
  });
});
