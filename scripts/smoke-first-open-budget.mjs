#!/usr/bin/env node
/**
 * CI regression gate for first store open after an upgrade (T15691 AC4).
 *
 * Before T15691 (#3538), `rebaselineChash` re-hashed every synced row in every
 * pending migration bracket, pushing a 3 GB store's first open from ~5 s to
 * ~200 s. This smoke tests the BUILT CLI (`packages/cleo/dist/cli/index.js`)
 * on a throwaway sandbox store with:
 *   - {@link SEEDED_UNTOUCHED_ROWS} **in-baseline** rows in `brain_observations`
 *     carrying their real live `chash` (computed with core's `rowChash`), so a
 *     regression that drops per-migration table scoping re-hashes every row on
 *     every pending migration bracket and breaches {@link FIRST_OPEN_BUDGET_MS}
 *     on wall-clock time alone.
 *   - One sentinel `_sync_row_meta` entry in every other untouched project
 *     synced table (`syncSetTables('project')` minus {@link ROLLED_BACK_TABLES}),
 *     so scanning any untouched synced table marks it `suspect:<tbl>` and fails
 *     the tripwire immediately.
 *   - 9 real additive post-v2026.12.19 project migrations rolled back to pending.
 *
 * The gate runs `cleo session status` once against that sandbox and fails if:
 *   1. The command exits non-zero, times out, emits a store/migration error,
 *      or returns an invalid/failing JSON envelope.
 *   2. Fewer than the expected rolled-back migrations ran.
 *   3. Wall-clock time exceeds {@link FIRST_OPEN_BUDGET_MS}.
 *   4. Any untouched synced table was marked `suspect:<tbl>` in `_sync_meta`.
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
export const FIRST_OPEN_BUDGET_MS = 6_000;

/** Hard process timeout so a hung open fails cleanly with its real timing. */
export const FIRST_OPEN_TIMEOUT_MS = 60_000;

/** In-baseline synced rows seeded into `brain_observations` (untouched by the rolled-back migrations). */
export const SEEDED_UNTOUCHED_ROWS = 20_000;

/** Untouched synced table carrying {@link SEEDED_UNTOUCHED_ROWS} real in-baseline rows. */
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
export const ROLLED_BACK_TABLES = Object.freeze([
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
 *   suspectUntouchedTables: readonly string[],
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
    suspectUntouchedTables,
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
  if (ms > budgetMs) {
    return {
      ok: false,
      error: `first open took ${(ms / 1000).toFixed(2)}s, over its ${(budgetMs / 1000).toFixed(1)}s budget`,
    };
  }
  if (suspectUntouchedTables.length > 0) {
    return {
      ok: false,
      error: `untouched synced table(s) marked suspect (migration hooks scanned untouched rows): ${suspectUntouchedTables.join(', ')}`,
    };
  }
  return { ok: true, error: null };
}

/**
 * Load sync helpers lazily from the built `@cleocode/core` dist so unit tests
 * can import this module without requiring a workspace build.
 */
async function loadBuiltSyncHelpers() {
  const distSync = join(REPO_ROOT, 'packages/core/dist/store/sync');
  const capturePath = join(distSync, 'capture.js');
  const flagsPath = join(distSync, 'flags.js');
  const sealerPath = join(distSync, 'sealer.js');
  for (const p of [capturePath, flagsPath, sealerPath]) {
    if (!existsSync(p)) {
      throw new Error(`Built core sync helper missing at ${p}; run pnpm run build first.`);
    }
  }
  const [{ captureTableDef }, { syncSetTables }, { rowChash }] = await Promise.all([
    import(capturePath),
    import(flagsPath),
    import(sealerPath),
  ]);
  return { captureTableDef, syncSetTables, rowChash };
}

/**
 * Apply the sync-journal schema folders directly onto the fixture DB, seed
 * in-baseline rows with real live `chash` in {@link UNTOUCHED_SYNC_TABLE}, seed
 * sentinel rows for every other untouched project synced table, and roll back
 * {@link ROLLED_BACK_MIGRATIONS} so the next CLI open runs a real upgrade.
 *
 * @param {string} dbPath - Sandbox project `cleo.db` path.
 * @param {number} rows - Number of in-baseline rows to seed in `brain_observations`.
 * @param {{ captureTableDef: Function, syncSetTables: Function, rowChash: Function }} syncHelpers
 * @returns {{ drizzleBefore: number, rolledBackCount: number, untouchedTables: string[] }}
 */
function prepareFixtureStore(dbPath, rows, syncHelpers) {
  const { captureTableDef, syncSetTables, rowChash } = syncHelpers;
  const db = new DatabaseSync(dbPath); // db-open-allowed: first-open budget smoke fixture setup (T15691)
  try {
    db.exec('PRAGMA foreign_keys = OFF');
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

    const rolledBackSet = new Set(ROLLED_BACK_TABLES);
    const untouchedTables = syncSetTables('project').filter((tbl) => !rolledBackSet.has(tbl));
    if (!untouchedTables.includes(UNTOUCHED_SYNC_TABLE)) {
      throw new Error(`Expected ${UNTOUCHED_SYNC_TABLE} to be in project syncSetTables`);
    }

    const obsDef = captureTableDef(db, 'project', UNTOUCHED_SYNC_TABLE);
    if (!obsDef) {
      throw new Error(`captureTableDef returned null for ${UNTOUCHED_SYNC_TABLE}`);
    }

    // Seed `rows` in-baseline rows in `brain_observations` with identical
    // non-key content so every row shares the exact real live `chash` computed
    // by `rowChash`. Because all `rows` match baseline, a regression that drops
    // table scoping never marks `brain_observations` suspect after migration 1
    // and therefore re-hashes every row on EVERY migration bracket.
    db.exec('BEGIN IMMEDIATE');
    const insertObs = db.prepare(
      `INSERT INTO ${UNTOUCHED_SYNC_TABLE} (id, type, title, narrative, created_at, valid_at, uid)
       VALUES (?, 'discovery', ?, ?, ?, ?, ?)`,
    );
    const insertMeta = db.prepare(
      `INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version, deleted, chash)
       VALUES (?, ?, ?, '01929a3e-7f00-7000-8000-000000000001', 1, 0, ?)`,
    );
    const title = 'Seeded in-baseline observation';
    const body = 'first-open budget smoke seeded observation payload '.repeat(4);

    // Insert row 0 first so we can compute its exact live `chash` once.
    const uid0 = 'uid-smoke-000000';
    insertObs.run('O-smoke-000000', title, body, nowIso, nowIso, uid0);
    const realChash = rowChash(db, 'project', obsDef, uid0);
    if (!realChash) {
      throw new Error(`rowChash returned null for ${UNTOUCHED_SYNC_TABLE} seed row`);
    }
    insertMeta.run(
      UNTOUCHED_SYNC_TABLE,
      uid0,
      '0000178000000000:000000:01929a3e-7f00-7000-8000-000000000001',
      realChash,
    );

    for (let i = 1; i < rows; i++) {
      const id = `O-smoke-${String(i).padStart(6, '0')}`;
      const uid = `uid-smoke-${String(i).padStart(6, '0')}`;
      const hlc = `0000178000000000:${String(i).padStart(6, '0')}:01929a3e-7f00-7000-8000-000000000001`;
      insertObs.run(id, title, body, nowIso, nowIso, uid);
      insertMeta.run(UNTOUCHED_SYNC_TABLE, uid, hlc, realChash);
    }
    if (rows > 1) {
      const lastUid = `uid-smoke-${String(rows - 1).padStart(6, '0')}`;
      const lastChash = rowChash(db, 'project', obsDef, lastUid);
      if (lastChash !== realChash) {
        throw new Error(
          `Seeded ${UNTOUCHED_SYNC_TABLE} rows did not stay in baseline (${lastChash} !== ${realChash})`,
        );
      }
    }
    db.prepare('INSERT OR REPLACE INTO _sync_ledger (tbl, live, held) VALUES (?, ?, 0)').run(
      UNTOUCHED_SYNC_TABLE,
      rows,
    );

    // Seed one divergent sentinel row in `_sync_row_meta` for every other
    // untouched synced table. If any migration hook scans an untouched table,
    // `chashOf !== sentinel` marks `suspect:<tbl>` in `_sync_meta`.
    for (const tbl of untouchedTables) {
      if (tbl === UNTOUCHED_SYNC_TABLE) continue;
      insertMeta.run(
        tbl,
        `uid-smoke-sentinel-${tbl}`,
        '0000178000000000:999999:01929a3e-7f00-7000-8000-000000000001',
        'v0:untouched-sentinel',
      );
    }

    // Drop the rolled-back objects and remove their journal rows so the next
    // `cleo session status` executes all 9 migrations in real brackets.
    for (const idx of ROLLED_BACK_INDEXES) {
      db.exec(`DROP INDEX IF EXISTS "${idx}"`);
    }
    for (const tbl of ROLLED_BACK_TABLES) {
      db.exec(`DROP TABLE IF EXISTS "${tbl}"`);
    }
    const delByHash = db.prepare('DELETE FROM main.__drizzle_migrations WHERE hash = ?');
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

    const drizzleBefore = db.prepare('SELECT COUNT(*) AS n FROM main.__drizzle_migrations').get().n;
    return { drizzleBefore, rolledBackCount, untouchedTables };
  } finally {
    db.close();
  }
}

/**
 * Inspect the sandbox store after the first open finishes.
 *
 * @param {string} dbPath - Sandbox project `cleo.db` path.
 * @param {readonly string[]} untouchedTables - Every untouched project synced table.
 * @returns {{ drizzleAfter: number, suspectUntouchedTables: string[] }}
 */
function inspectAfterOpen(dbPath, untouchedTables) {
  const db = new DatabaseSync(dbPath, { readOnly: true }); // db-open-allowed: first-open budget smoke verification (T15691)
  try {
    const drizzleAfter = db.prepare('SELECT COUNT(*) AS n FROM main.__drizzle_migrations').get().n;
    const suspectKeys = db
      .prepare("SELECT key FROM _sync_meta WHERE key LIKE 'suspect:%'")
      .all()
      .map((row) => String(row.key).slice('suspect:'.length));
    const untouchedSet = new Set(untouchedTables);
    const suspectUntouchedTables = suspectKeys.filter((tbl) => untouchedSet.has(tbl)).sort();
    return { drizzleAfter, suspectUntouchedTables };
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
 * @returns {Promise<{
 *   ok: boolean,
 *   error: string | null,
 *   ms: number,
 *   budgetMs: number,
 *   load: number,
 *   rows: number,
 *   untouchedTableCount: number,
 *   appliedMigrations: number,
 *   suspectUntouchedTables: string[],
 * }>}
 */
export async function runFirstOpenBudgetSmoke(opts = {}) {
  const cli = opts.cli ?? join(REPO_ROOT, 'packages/cleo/dist/cli/index.js');
  const budgetMs = opts.budgetMs ?? FIRST_OPEN_BUDGET_MS;
  const rows = opts.rows ?? SEEDED_UNTOUCHED_ROWS;
  const timeoutMs = opts.timeoutMs ?? FIRST_OPEN_TIMEOUT_MS;

  if (!existsSync(cli)) {
    throw new Error(`Built CLI missing at ${cli}; run pnpm run build first.`);
  }

  const syncHelpers = await loadBuiltSyncHelpers();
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

    const { drizzleBefore, rolledBackCount, untouchedTables } = prepareFixtureStore(
      dbPath,
      rows,
      syncHelpers,
    );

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

    const { drizzleAfter, suspectUntouchedTables } = inspectAfterOpen(dbPath, untouchedTables);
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
      suspectUntouchedTables,
    });

    return {
      ...verdict,
      ms,
      budgetMs,
      load,
      rows,
      untouchedTableCount: untouchedTables.length,
      appliedMigrations,
      suspectUntouchedTables,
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
  const result = await runFirstOpenBudgetSmoke(parseCliArgs(process.argv.slice(2)));
  const summary =
    `smoke-first-open-budget: ${result.ok ? 'PASS' : 'FAIL'} ` +
    `(${(result.ms / 1000).toFixed(2)}s / ${(result.budgetMs / 1000).toFixed(1)}s budget, ` +
    `${result.appliedMigrations} migrations, ${result.rows} in-baseline rows, ` +
    `${result.untouchedTableCount} untouched synced tables guarded, ` +
    `load ${result.load}${result.error ? `, error: ${result.error}` : ''})\n`;
  process.stderr.write(summary);
  process.exit(result.ok ? 0 : 1);
}
