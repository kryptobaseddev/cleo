#!/usr/bin/env node
/**
 * CI regression gate for first store open after an upgrade (T15691 AC4).
 *
 * Before T15691 (#3538), `rebaselineChash` re-hashed every synced row in every
 * pending migration bracket, pushing a 3 GB store's first open from ~5 s to
 * ~200 s. This smoke tests the BUILT CLI (`packages/cleo/dist/cli/index.js`)
 * on a throwaway sandbox store seeded with {@link SEEDED_UNTOUCHED_ROWS} sealed
 * rows in an untouched synced table (`brain_observations`) and 9 real additive
 * post-v2026.12.19 project migrations rolled back to pending.
 *
 * The gate runs `cleo session status` once against that sandbox and fails if:
 *   1. The command exits non-zero, times out, emits a store/migration error,
 *      or returns an invalid/failing JSON envelope.
 *   2. Fewer than the expected rolled-back migrations ran.
 *   3. Wall-clock time exceeds {@link FIRST_OPEN_BUDGET_MS}.
 *   4. The untouched synced table (`brain_observations`) was re-hashed and
 *      marked `suspect:brain_observations` in `_sync_meta` (proving the
 *      migration runner did not regress to full-store re-baselining).
 *
 * Never opens or mutates any live store: every root (`HOME`, `CLEO_HOME`,
 * `CLEO_ROOT`, `CLEO_DIR`, `XDG_*`) points inside one owned temporary sandbox
 * via {@link sandboxEnvironment}.
 *
 * Usage: node scripts/smoke-first-open-budget.mjs [--budget-ms <ms>] [--rows <n>]
 *
 * @task T15691
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_MIGRATIONS_DIR = join(REPO_ROOT, 'packages/core/migrations/drizzle-cleo-project');
const SYNC_JOURNAL_MIGRATIONS_DIR = join(REPO_ROOT, 'packages/core/migrations/sync-journal');

/** Maximum allowed wall-clock duration for the seeded first-open upgrade in CI. */
export const FIRST_OPEN_BUDGET_MS = 10_000;

/** Hard process timeout so a hung open fails cleanly with its real timing. */
export const FIRST_OPEN_TIMEOUT_MS = 60_000;

/** Synced rows seeded into `brain_observations` (untouched by the rolled-back migrations). */
export const SEEDED_UNTOUCHED_ROWS = 20_000;

/** Untouched synced table whose `_sync_row_meta` carries a sentinel hash. */
export const UNTOUCHED_SYNC_TABLE = 'brain_observations';

/**
 * Additive post-v2026.12.19 project migrations rolled back in the sandbox so
 * the built CLI executes a real multi-migration upgrade bracket sequence.
 */
export const ROLLED_BACK_MIGRATIONS = Object.freeze([
  '20261222120000_t14981-task-operation-results',
  '20261222123000_t15489-task-operation-grant-usage',
  '20261222130000_t14981-task-claim-reservations',
  '20261222140000_t14981-task-v1-outbox',
  '20261222150000_t14981-operation-ledger-effects',
  '20261222160000_t14981-rpc-grant-usage',
  '20261222170000_t14981-pending-operation-owner',
  '20261224040000_t15642-lead-records',
  '20261224220000_t15726-session-hold-candidates',
]);

/** Tables created by {@link ROLLED_BACK_MIGRATIONS}, dropped before re-opening. */
const ROLLED_BACK_TABLES = Object.freeze([
  'tasks_task_operation_results',
  'tasks_task_claim_reservations',
  'tasks_task_v1_outbox',
  'tasks_rpc_grant_usage',
  'tasks_lead_records',
]);

/** Indexes created by {@link ROLLED_BACK_MIGRATIONS}, dropped before re-opening. */
const ROLLED_BACK_INDEXES = Object.freeze(['idx_tasks_sessions_hold_candidates']);

/** stderr patterns that indicate an unhealthy store open or migration failure. */
const STORE_FAILURE =
  /no such table|error in view|database disk image is malformed|migration\S* fail/i;

function parseEnvelope(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Evaluate the outcome of a timed first-open run against the T15691 budget and
 * correctness invariants.
 *
 * @param {{
 *   exit: number | string,
 *   timedOut?: boolean,
 *   timeoutMs?: number,
 *   ms: number,
 *   budgetMs?: number,
 *   stdout: string,
 *   stderr: string,
 *   expectedMigrations: number,
 *   appliedMigrations: number,
 *   untouchedTableSuspect: boolean,
 * }} input
 * @returns {{ ok: boolean, error: string | null }}
 */
export function evaluateFirstOpenResult(input) {
  const {
    exit,
    timedOut = false,
    timeoutMs = FIRST_OPEN_TIMEOUT_MS,
    ms,
    budgetMs = FIRST_OPEN_BUDGET_MS,
    stdout,
    stderr,
    expectedMigrations,
    appliedMigrations,
    untouchedTableSuspect,
  } = input;

  if (timedOut) {
    return {
      ok: false,
      error: `timed out after ${(timeoutMs / 1000).toFixed(1)}s (exit ${exit})`,
    };
  }
  if (exit !== 0) {
    return { ok: false, error: `cleo session status exited ${exit}` };
  }
  if (STORE_FAILURE.test(stderr)) {
    const matched = (stderr.match(STORE_FAILURE) ?? ['store failure'])[0];
    return { ok: false, error: `store error on stderr: ${matched}` };
  }
  const envelope = parseEnvelope(stdout);
  if (!envelope || envelope.success !== true) {
    return {
      ok: false,
      error: envelope?.error?.message ?? 'stdout was not a success:true LAFS envelope',
    };
  }
  if (appliedMigrations < expectedMigrations) {
    return {
      ok: false,
      error: `expected at least ${expectedMigrations} pending migrations to apply, saw ${appliedMigrations}`,
    };
  }
  if (untouchedTableSuspect) {
    return {
      ok: false,
      error: `untouched synced table ${UNTOUCHED_SYNC_TABLE} was marked suspect (migration hooks scanned untouched rows)`,
    };
  }
  if (ms > budgetMs) {
    return {
      ok: false,
      error: `first open took ${(ms / 1000).toFixed(2)}s, over its ${(budgetMs / 1000).toFixed(1)}s budget`,
    };
  }
  return { ok: true, error: null };
}

/**
 * Apply the sync-journal schema folders directly onto the fixture DB, seed
 * sealed rows in {@link UNTOUCHED_SYNC_TABLE}, and roll back
 * {@link ROLLED_BACK_MIGRATIONS} so the next CLI open runs a real upgrade.
 *
 * @param {string} dbPath - Sandbox project `cleo.db` path.
 * @param {number} rows - Number of sealed rows to seed in `brain_observations`.
 * @returns {{ drizzleBefore: number, rolledBackCount: number }}
 */
function prepareFixtureStore(dbPath, rows) {
  const db = new DatabaseSync(dbPath); // db-open-allowed: first-open budget smoke fixture setup (T15691)
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    // Apply sync-journal schema so `_sync_meta` and `_sync_row_meta` exist with
    // exact production definitions, triggering `syncMigrationHooks`.
    const nowIso = '2026-06-01T00:00:00.000Z';
    const syncFolders = readdirSync(SYNC_JOURNAL_MIGRATIONS_DIR)
      .filter((entry) => existsSync(join(SYNC_JOURNAL_MIGRATIONS_DIR, entry, 'migration.sql')))
      .sort();
    for (const folder of syncFolders) {
      const sqlFile = join(SYNC_JOURNAL_MIGRATIONS_DIR, folder, 'migration.sql');
      const raw = readFileSync(sqlFile, 'utf8');
      for (const stmt of raw.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed.length > 0) db.exec(trimmed);
      }
      db.prepare('INSERT OR REPLACE INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
        `schema:${folder}`,
        sha256File(sqlFile),
        nowIso,
      );
    }

    // Seed `rows` sealed rows in `brain_observations` with a sentinel chash.
    // Because none of `ROLLED_BACK_MIGRATIONS` touch `brain_observations`, a
    // healthy upgrade never hashes them; if a regression scans all synced
    // tables, `chashOf !== sentinel` both blows the time budget and marks
    // `suspect:brain_observations`.
    db.exec('BEGIN IMMEDIATE');
    const insertObs = db.prepare(
      `INSERT INTO ${UNTOUCHED_SYNC_TABLE} (id, type, title, narrative, created_at, valid_at, uid)
       VALUES (?, 'discovery', ?, ?, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version, deleted, chash)
       VALUES (?, ?, ?, '01929a3e-7f00-7000-8000-000000000001', 1, 0, 'v0:untouched-sentinel')`,
    );
    const body = 'first-open budget smoke seeded observation payload '.repeat(4);
    for (let i = 0; i < rows; i++) {
      const id = `O-smoke-${String(i).padStart(6, '0')}`;
      const uid = `uid-smoke-${String(i).padStart(6, '0')}`;
      const hlc = `0000178000000000:${String(i).padStart(6, '0')}:01929a3e-7f00-7000-8000-000000000001`;
      insertObs.run(id, `Seeded observation ${i}`, body, nowIso, nowIso, uid);
      insertMeta.run(UNTOUCHED_SYNC_TABLE, uid, hlc);
    }
    db.prepare('INSERT OR REPLACE INTO _sync_ledger (tbl, live, held) VALUES (?, ?, 0)').run(
      UNTOUCHED_SYNC_TABLE,
      rows,
    );

    // Drop the rolled-back objects and remove their journal rows so the next
    // `cleo session status` executes all 9 migrations in real brackets.
    for (const idx of ROLLED_BACK_INDEXES) {
      db.exec(`DROP INDEX IF EXISTS "${idx}"`);
    }
    for (const tbl of ROLLED_BACK_TABLES) {
      db.exec(`DROP TABLE IF EXISTS "${tbl}"`);
    }
    const delByHash = db.prepare('DELETE FROM __drizzle_migrations WHERE hash = ?');
    let rolledBackCount = 0;
    for (const folder of ROLLED_BACK_MIGRATIONS) {
      const sqlFile = join(PROJECT_MIGRATIONS_DIR, folder, 'migration.sql');
      if (!existsSync(sqlFile)) {
        throw new Error(`Missing migration fixture folder: ${folder}`);
      }
      const res = delByHash.run(sha256File(sqlFile));
      rolledBackCount += Number(res.changes ?? 0);
    }
    if (rolledBackCount !== ROLLED_BACK_MIGRATIONS.length) {
      throw new Error(
        `Expected to roll back ${ROLLED_BACK_MIGRATIONS.length} migrations, deleted ${rolledBackCount} journal rows`,
      );
    }
    db.exec('COMMIT');

    const drizzleBefore = db.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get().n;
    return { drizzleBefore, rolledBackCount };
  } finally {
    db.close();
  }
}

/**
 * Inspect the sandbox store after the first open finishes.
 *
 * @param {string} dbPath - Sandbox project `cleo.db` path.
 * @returns {{ drizzleAfter: number, untouchedTableSuspect: boolean }}
 */
function inspectAfterOpen(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true }); // db-open-allowed: first-open budget smoke verification (T15691)
  try {
    const drizzleAfter = db.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get().n;
    const suspectRow = db
      .prepare('SELECT value FROM _sync_meta WHERE key = ?')
      .get(`suspect:${UNTOUCHED_SYNC_TABLE}`);
    return { drizzleAfter, untouchedTableSuspect: suspectRow !== undefined };
  } finally {
    db.close();
  }
}

/**
 * Run the full first-open budget smoke against the built CLI.
 *
 * @param {{
 *   cli?: string,
 *   budgetMs?: number,
 *   rows?: number,
 *   timeoutMs?: number,
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   error: string | null,
 *   ms: number,
 *   budgetMs: number,
 *   load: number,
 *   rows: number,
 *   appliedMigrations: number,
 *   untouchedTableSuspect: boolean,
 * }}
 */
export function runFirstOpenBudgetSmoke(opts = {}) {
  const cli = opts.cli ?? join(REPO_ROOT, 'packages/cleo/dist/cli/index.js');
  const budgetMs = opts.budgetMs ?? FIRST_OPEN_BUDGET_MS;
  const rows = opts.rows ?? SEEDED_UNTOUCHED_ROWS;
  const timeoutMs = opts.timeoutMs ?? FIRST_OPEN_TIMEOUT_MS;

  if (!existsSync(cli)) {
    throw new Error(`Built CLI missing at ${cli}; run pnpm run build first.`);
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'cleo-first-open-budget-'));
  try {
    const env = sandboxEnvironment(sandbox);
    env.CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS = '1';
    env.CLEO_NO_UPDATE_NOTICE = '1';

    // Bootstrap the sandbox store with the built CLI so schema, project-id,
    // and config match the exact build under test.
    const init = spawnSync(process.execPath, [cli, 'init', 'first-open-budget'], {
      cwd: env.CLEO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (init.status !== 0) {
      throw new Error(`cleo init failed (${init.status}): ${init.stderr || init.stdout}`);
    }

    // Start an active session before rolling back migrations so the measured
    // `cleo session status` exits 0 with a real bound session (matching an
    // active project store) and exercises the sessions index migration too.
    const started = spawnSync(
      process.execPath,
      [
        cli,
        'session',
        'start',
        '--scope',
        'global',
        '--name',
        'first-open-budget',
        '--agent',
        'first-open-budget',
      ],
      {
        cwd: env.CLEO_ROOT,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    if (started.status !== 0) {
      throw new Error(
        `cleo session start failed (${started.status}): ${started.stderr || started.stdout}`,
      );
    }
    const sessionId = parseEnvelope(started.stdout ?? '')?.data?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      env.CLEO_SESSION_ID = sessionId;
    }

    const dbPath = join(env.CLEO_DIR, 'cleo.db');
    // Remove any pre-migration safety backup left by init so the measured open
    // exercises the real safety copy + pre-migration snapshot path.
    for (const entry of readdirSync(env.CLEO_DIR)) {
      if (entry.startsWith('cleo.db.pre-migration') || entry.endsWith('.bak')) {
        unlinkSync(join(env.CLEO_DIR, entry));
      }
    }

    const { drizzleBefore, rolledBackCount } = prepareFixtureStore(dbPath, rows);

    const load = Number(loadavg()[0].toFixed(2));
    const t0 = performance.now();
    const run = spawnSync(process.execPath, [cli, 'session', 'status'], {
      cwd: env.CLEO_ROOT,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
    const ms = Math.round(performance.now() - t0);
    const exit = run.status ?? (run.signal ? `signal ${run.signal}` : 'error');
    const timedOut = run.error?.code === 'ETIMEDOUT';

    const { drizzleAfter, untouchedTableSuspect } = inspectAfterOpen(dbPath);
    const appliedMigrations = drizzleAfter - drizzleBefore;

    const verdict = evaluateFirstOpenResult({
      exit,
      timedOut,
      timeoutMs,
      ms,
      budgetMs,
      stdout: run.stdout ?? '',
      stderr: run.stderr ?? '',
      expectedMigrations: rolledBackCount,
      appliedMigrations,
      untouchedTableSuspect,
    });

    return {
      ...verdict,
      ms,
      budgetMs,
      load,
      rows,
      appliedMigrations,
      untouchedTableSuspect,
    };
  } finally {
    waitForSandboxProcesses(sandbox, { timeoutMs: 15_000 });
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--budget-ms') {
      opts.budgetMs = Number(argv[++i]);
    } else if (arg === '--rows') {
      opts.rows = Number(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (isMain(import.meta.url)) {
  const result = runFirstOpenBudgetSmoke(parseCliArgs(process.argv.slice(2)));
  const summary =
    `smoke-first-open-budget: ${result.ok ? 'PASS' : 'FAIL'} ` +
    `(${(result.ms / 1000).toFixed(2)}s / ${(result.budgetMs / 1000).toFixed(1)}s budget, ` +
    `${result.appliedMigrations} migrations, ${result.rows} untouched synced rows, ` +
    `load ${result.load}${result.error ? `, error: ${result.error}` : ''})\n`;
  process.stderr.write(summary);
  process.exit(result.ok ? 0 : 1);
}
