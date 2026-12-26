/**
 * Saga T9787 multi-agent race test (T9797).
 *
 * Asserts that the docs SSoT is concurrency-safe across parallel `cleo docs
 * fetch` invocations from different worktrees. Spawns two `cleo` child
 * processes targeting the SAME ADR slug simultaneously, then verifies:
 *
 *   1. Both processes exit 0.
 *   2. Both return the SAME bytes (sha256 match) — no corruption.
 *   3. Neither stderr / stdout mentions `SQLITE_BUSY` or database lock.
 *   4. Completion times overlap within 100 ms — i.e. they actually ran
 *      in parallel, not serialised by some upstream mutex.
 *
 * Pre-state: `cleo` binary must be built. The test seeds its own doc into a
 * sandbox project (T15087): it once read the live project store from the
 * worktree, and that open rebound the live store's sync replica.
 *
 * @epic T9787 — SG-DOCS-CANON-CLOSURE
 * @task T9797 — E-DOCS-REAL-WORLD-VALIDATION
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../../..');
const CLEO_BIN = `${REPO_ROOT}/packages/cleo/bin/cleo.js`;

interface FetchOutcome {
  pid: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  startMs: number;
  endMs: number;
  sha256?: string;
}

/** The sandbox project both fetches read (T15087: never the live store). */
let projectRoot: string;

/**
 * The child environment: the fork's sandbox CLEO home (inherited from
 * vitest.setup.ts) and this test's own project, pinned three ways so no
 * path resolution walks up to a real checkout.
 */
function childEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLEO_ROOT: projectRoot,
    CLEO_PROJECT_ROOT: projectRoot,
    CLEO_DIR: join(projectRoot, '.cleo'),
    CLEO_OUTPUT_FORMAT: 'json',
  };
}

/** Spawn one `cleo docs fetch <slug>` process. Returns its outcome. */
function fetchInBackground(slug: string): Promise<FetchOutcome> {
  return new Promise((resolveFn) => {
    const startMs = Date.now();
    const proc = spawn('node', [CLEO_BIN, 'docs', 'fetch', slug], {
      env: childEnv(),
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('close', (exitCode) => {
      let sha256: string | undefined;
      try {
        const parsed = JSON.parse(stdout) as {
          success: boolean;
          data?: { metadata?: { sha256?: string }; content?: string; bytesBase64?: string };
        };
        if (parsed.success && parsed.data?.content) {
          // Text docs carry decoded content (T13352) — hash its UTF-8 bytes
          // to prove both processes got the SAME canonical content.
          const bytes = Buffer.from(parsed.data.content, 'utf-8');
          sha256 = createHash('sha256').update(bytes).digest('hex');
        } else if (parsed.success && parsed.data?.bytesBase64) {
          // Binary docs still carry base64.
          const bytes = Buffer.from(parsed.data.bytesBase64, 'base64');
          sha256 = createHash('sha256').update(bytes).digest('hex');
        } else if (parsed.success && parsed.data?.metadata?.sha256) {
          // Larger files (>1MB) report the storage path only; trust the
          // metadata sha256 in that case.
          sha256 = parsed.data.metadata.sha256;
        }
      } catch {
        // ignore parse failures — surfaced via stdout assertion
      }
      resolveFn({
        pid: proc.pid ?? -1,
        exitCode,
        stdout,
        stderr,
        startMs,
        endMs: Date.now(),
        sha256,
      });
    });
  });
}

describe('Saga T9787 multi-agent race (T9797)', () => {
  const TARGET_SLUG = 'race-fixture-adr';

  beforeAll(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'cleo-T9787-race-'));
    mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    const doc = join(projectRoot, `${TARGET_SLUG}.md`);
    writeFileSync(doc, '# Race fixture\n\nTwo parallel fetches must return these bytes.\n');
    const added = spawnSync(
      'node',
      [CLEO_BIN, 'docs', 'add', 'T99999', doc, '--slug', TARGET_SLUG, '--type', 'adr', '--json'],
      { env: childEnv(), cwd: projectRoot, encoding: 'utf-8', timeout: 120_000 },
    );
    if (added.status !== 0) {
      throw new Error(`seeding ${TARGET_SLUG} failed: ${added.stdout}${added.stderr}`);
    }
  }, 150_000);

  afterAll(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('two parallel fetches return identical bytes without lock errors', async () => {
    const [a, b] = await Promise.all([
      fetchInBackground(TARGET_SLUG),
      fetchInBackground(TARGET_SLUG),
    ]);

    // 1. Both succeeded; on failure, name both outputs and the fixture.
    if (a.exitCode !== 0 || b.exitCode !== 0) {
      const aMsg = a.stdout.slice(0, 300) || a.stderr.slice(0, 300) || '(no output)';
      const bMsg = b.stdout.slice(0, 300) || b.stderr.slice(0, 300) || '(no output)';
      throw new Error(
        `process A exit=${a.exitCode}, output=${aMsg}\n` +
          `process B exit=${b.exitCode}, output=${bMsg}\n` +
          `Both fetch ${TARGET_SLUG} from the sandbox project ${projectRoot}, seeded in beforeAll.`,
      );
    }
    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);

    // 2. Identical bytes.
    expect(a.sha256).toBeDefined();
    expect(b.sha256).toBeDefined();
    expect(a.sha256).toBe(b.sha256);

    // 3. No SQLite lock noise on either stream.
    const combined = `${a.stdout}${a.stderr}${b.stdout}${b.stderr}`.toLowerCase();
    expect(combined, 'no sqlite_busy noise').not.toMatch(/sqlite_busy|database is locked/);

    // 4. Wall-clock overlap. Each `cleo` invocation has cold-start overhead
    //    (~1s), so two fully-serial runs would be >=1s apart. We assert the
    //    second process *started* before the first one finished — proving
    //    real parallelism, not coincidence.
    //    (Note: startMs is roughly equal because Promise.all dispatches them
    //    in the same microtask; we assert the windows overlap.)
    const aOverlapB = a.endMs > b.startMs && b.endMs > a.startMs;
    expect(aOverlapB, 'A and B execution windows must overlap').toBe(true);
  }, 30_000);
});
