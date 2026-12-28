/** T15847. Exercise the actual launcher clients, daemon and direct CLI on one migrated fixture. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { WARM_FRAMES, warmPaths } from '../../packages/cleo/bin/warm-client.js';
import { isContextRead, isWarmCommand } from '../../packages/cleo/bin/warm-commands.js';
import { seed, withDaemon } from '../bench/installed-warm.mjs';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';

const pkg = fileURLToPath(new URL('../../packages/cleo', import.meta.url));
const native = process.env.CLEO_TEST_NATIVE_BIN;
const required = process.env.CLEO_TEST_REQUIRE_NATIVE_PARITY === '1';

// Preserve byte ordering and content. Replace only clocks and the per-request nonce.
function stable(stdout) {
  const { meta, data } = JSON.parse(stdout);
  expect(meta.requestId).toBeTypeOf('string');
  expect(meta.duration_ms).toBeTypeOf('number');
  return stdout
    .replace(`"requestId":"${meta.requestId}"`, '"requestId":"<id>"')
    .replace(`"timestamp":"${meta.timestamp}"`, '"timestamp":"<time>"')
    .replace(`"duration_ms":${meta.duration_ms}`, '"duration_ms":0')
    .replace(`"assessedAt":"${data?.knowledgeCoverage?.assessedAt}"`, '"assessedAt":"<time>"');
}

it.skipIf(!required && !native)('admits the same commands in Rust as in JS (T16149)', async () => {
  expect(native && existsSync(native), 'CLEO_TEST_NATIVE_BIN must be built').toBe(true);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'warm-rule-')));
  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: root,
    CLEO_HOME: root,
    CLEO_NATIVE: '0',
    CLEO_WARM: '1',
    CLEO_WARM_AUTOSTART: '0',
    CLEO_WARM_DIRECT: join(root, 'pkg/bin'),
  };
  const { socket, token } = warmPaths(root, env);
  let seen = [];
  // Notes what the client sends, then refuses it, so that every command ends in the stub.
  const server = createServer((peer) => {
    peer.on('error', () => {});
    peer.once('data', (line) => {
      seen.push(JSON.parse(line.toString()).argv);
      const code = 'E_WARM_VERSION';
      const frame = Buffer.alloc(5 + code.length);
      frame[0] = WARM_FRAMES.refuse;
      frame.writeUInt32BE(code.length, 1);
      frame.write(code, 5);
      peer.end(frame);
    });
  });
  try {
    mkdirSync(env.CLEO_WARM_DIRECT, { recursive: true });
    writeFileSync(join(root, 'pkg/package.json'), '{"version":"1.0.0"}');
    writeFileSync(join(root, 'pkg/bin/cleo.js'), 'process.exit(7)');
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, 'token');
    mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
    server.listen(socket);
    await once(server, 'listening');
    let admitted = 0;
    const cursor = `lead.${'a'.repeat(43)}`;
    const commands = [
      'find x|current|next --help|list|update T1|add x',
      'briefing|briefing --full|briefing inject|briefing -h',
      'session|session status|session status --help|session end|session board|session board --lead',
      `session board --lead --no-mbx --cursor ${cursor}|session board --lead --cursor lead.short`,
      'docs|docs fetch|docs fetch x|docs fetch x --content|docs update x',
      'memory|memory find|memory fetch|memory observe x|memory find x|memory fetch O-1,D001 P-2',
      'memory find x --help|memory find x -h|memory find x -|memory find -- x|memory find -x',
      'memory find x --limit 0|memory find x --limit=0|memory find x --limit -1|memory find x --limits 1',
      'memory find --type lesson x --no-docs|memory find x --type=a=b|memory find x --=y',
      'memory find x --agent one --exact-only|memory find x --describe|memory find x --unknown=1',
      'memory fetch O-1 --field /data/results|memory fetch O-1 --session s',
      'memory fetch O-1 --idempotency-key k|memory fetch --json',
    ].flatMap((line) => line.split('|').map((command) => command.split(' ')));
    for (const args of [...commands, ['memory', 'find', ''], ['memory', 'find', 'two words']]) {
      seen = [];
      const child = spawn(native, args, { cwd: root, env, stdio: 'ignore' });
      const [code] = await once(child, 'exit');
      expect(code, args.join(' ')).toBe(7);
      expect(seen, args.join(' ')).toEqual(isWarmCommand(args) ? [args] : []);
      admitted += seen.length;
    }
    expect(admitted).toBeGreaterThan(15);
  } finally {
    server.close();
    rmSync(dirname(socket), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!required && !native)(
  'compares context reads, including errors, with no silent fallback',
  async () => {
    expect(native && existsSync(native), 'CLEO_TEST_NATIVE_BIN must be built').toBe(true);
    expect(existsSync(join(pkg, 'dist/cli/index.js')), 'build the CLI first').toBe(true);
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'warm-reads-')));
    try {
      writeFileSync(join(root, '.cleo-test-sandbox'), '');
      const env = {
        ...sandboxEnvironment(root),
        PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
        CLEO_NATIVE: '0',
        CLEO_WARM_DIRECT: join(pkg, 'bin'),
        CLEO_WARM_AUTOSTART: '0',
        CLEO_NO_UPDATE_NOTICE: '1',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_EXECUTION_SESSION_ID: 'parity-exec',
      };
      const options = { cwd: env.CLEO_ROOT, encoding: 'utf8', timeout: 30000, env };
      function run(args, warm, exe = process.execPath) {
        const argv =
          exe === native
            ? args
            : ['--disable-warning=ExperimentalWarning', join(pkg, 'bin/cleo.js'), ...args];
        const result = spawnSync(exe, argv, { ...options, env: { ...env, CLEO_WARM: warm } });
        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        return result;
      }
      const reads = seed((args) => {
        const result = run(args, '0');
        expect(result.status, result.stderr + result.stdout).toBe(0);
        return result.stdout;
      }, env).filter(([args]) => isContextRead(args));
      // The stored pattern gives the briefing a retrieval hit too, so its deferred log is observable.
      expect(reads.map(([args]) => args.slice(0, 2).join(' '))).toEqual([
        'briefing',
        'session status',
        'docs fetch',
        'memory find',
        'memory fetch',
      ]);
      // No daemon exists yet. The native front door must still produce the direct result.
      for (const [args, verify] of reads) {
        const direct = run(args, '0');
        const fallback = run(args, '1', native);
        verify(direct.stdout);
        expect(fallback.status, fallback.stderr).toBe(direct.status);
        expect(fallback.stderr).toBe(direct.stderr);
        expect(stable(fallback.stdout)).toBe(stable(direct.stdout));
      }
      await withDaemon(pkg, options, true, async (check) => {
        for (const [args, verify] of [...reads, [['docs', 'fetch', 'missing']]]) {
          const direct = run(args, '0');
          expect(direct.status, direct.stderr + direct.stdout).toBe(verify ? 0 : 4);
          verify?.(direct.stdout);
          for (const exe of [native, process.execPath]) {
            const warm = run(args, '1', exe);
            expect(warm.status, warm.stderr + warm.stdout).toBe(direct.status);
            expect(warm.stderr).toBe(direct.stderr);
            expect(stable(warm.stdout)).toBe(stable(direct.stdout));
            await check(1);
          }
        }
        const raw = run(['docs', 'fetch', 'warm-fixture', '--content'], '1', native);
        expect(raw.status, raw.stderr).toBe(0);
        expect(raw.stdout).toBe('Warm naïve fixture\n');
        await check(1);
        // A grade audit appends on every dispatch. It belongs to the direct CLI.
        env.CLEO_SESSION_GRADE = 'true';
        for (const [args, verify] of reads) {
          const result = run(args, '1');
          expect(result.status, result.stderr + result.stdout).toBe(0);
          verify(result.stdout);
          await check(0);
        }
      });
      const rows = readFileSync(join(env.CLEO_HOME, 'profile.jsonl'), 'utf8').trim().split('\n');
      expect(rows.length).toBeGreaterThanOrEqual(13);
      const [first, ...repeated] = rows.map((line) => JSON.parse(line).changes);
      // The first handle can acquire one schema lease, prune the released row and
      // release its own epoch. No application writes or later leases are allowed.
      expect([
        [],
        [
          ['INSERT INTO', '_writer_leases', 1],
          ['DELETE FROM', '_writer_leases', 1],
          ['release', '_writer_leases', 1],
        ],
      ]).toContainEqual(first);
      expect(repeated.flat()).toEqual([]);
      const retrievals = readFileSync(join(env.CLEO_HOME, 'retrievals.jsonl'), 'utf8')
        .trim()
        .split('\n');
      // One row for each briefing, find and fetch, through either client.
      expect(retrievals).toEqual(Array(6).fill(env.CLEO_SESSION_ID));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
