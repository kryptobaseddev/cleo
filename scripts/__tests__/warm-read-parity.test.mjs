/** T15847. Exercise the actual launcher clients, daemon and direct CLI on one migrated fixture. */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { isContextRead } from '../../packages/cleo/bin/warm-commands.js';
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
      expect(reads.map(([args]) => args.join(' '))).toEqual([
        'briefing',
        'session status',
        'docs fetch warm-fixture',
      ]);
      // Give both briefings a real retrieval hit so the deferred log is observable.
      const pattern = run(
        ['memory', 'store', '--type', 'pattern', '--content', 'Warm context pattern'],
        '0',
      );
      expect(pattern.status, pattern.stderr + pattern.stdout).toBe(0);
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
      expect(rows.length).toBeGreaterThanOrEqual(9);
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
      expect(retrievals).toEqual([env.CLEO_SESSION_ID, env.CLEO_SESSION_ID]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
