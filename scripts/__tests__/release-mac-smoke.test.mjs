/**
 * The release real-store smoke (T14104, T14250) against fixture stores and a
 * stub CLI: it snapshots each store into a sandbox, neutralises the copy's
 * test commands, runs every step, and fails (exit 1) when the copy does not
 * open or migrate.
 *
 * The stub stands in for the built CLI so the script's own logic is tested in
 * the scripts job, which has no build; the release step runs the real CLI.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sandboxEnvironment } from '../lib/sandbox-env.mjs';
import {
  DISABLED_TEST_EXIT,
  neutralizeTesting,
  runSteps,
  SMOKE_STEPS,
  smokeStores,
} from '../release-mac-smoke.mjs';

/**
 * A stub CLI answering the smoke's steps with LAFS-shaped envelopes. It reads
 * every view of the copied store first, as a real open does, so a view over a
 * dropped table fails the way v2026.10.10 did.
 */
const STUB_CLI = `
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const ok = (data) => out({ success: true, data });
const db = new DatabaseSync(path.join(process.cwd(), '.cleo', 'cleo.db'));
try {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all()) {
    db.prepare('SELECT * FROM ' + name).all();
  }
} catch (err) {
  process.stderr.write(String(err.message) + '\\n');
  process.exit(1);
}
const cmd = args.slice(0, 2).join(' ');
const counter = path.join(process.cwd(), 'ids');
const next = () => {
  const n = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1;
  fs.writeFileSync(counter, String(n));
  return 'T' + (2100 + n);
};
if (args[0] === '--version') ok({ version: '0.0.0-stub' });
else if (cmd === 'session start') ok({ id: 'ses_stub' });
else if (args[0] === 'add') ok({ created: [next()] });
else if (args[0] === 'show') ok({ task: { id: args[1], status: 'cancelled' } });
else if (args[0] === 'done') {
  const ctx = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.cleo', 'project-context.json'), 'utf8'));
  if (!ctx.testing.command.includes('exit(${DISABLED_TEST_EXIT})')) process.exit(3);
  ok({ taskId: args[1], blockers: [{ code: 'cancelled-child-waiver', message: 'waive it' }] });
} else if (cmd === 'docs list') {
  // Newest first, the window holds only slug-less attachments (preserved
  // worker reports); --orderBy slug puts slug-bearing docs first (T14702).
  const bySlug = args[args.indexOf('--orderBy') + 1] === 'slug';
  ok({ attachments: bySlug ? [{ id: 'a2', slug: 'smoke-doc' }, { id: 'a1' }] : [{ id: 'a1' }] });
}
else if (cmd === 'docs fetch') {
  if (!fs.existsSync(path.join(process.cwd(), '.cleo', 'blobs', 'blobs', 'doc'))) process.exit(4);
  ok({ slug: args[2] });
} else ok({ argv: args, session: process.env.CLEO_SESSION_ID ?? null });
`;

describe('release-mac-smoke (T14250)', () => {
  let root;
  let cli;
  let globalDb;

  /** A project whose store holds `sql`, with a docs blob and a real test command. */
  const project = (name, sql) => {
    const dir = join(root, name);
    mkdirSync(join(dir, '.cleo', 'blobs', 'blobs'), { recursive: true });
    const db = new DatabaseSync(join(dir, '.cleo', 'cleo.db'));
    db.exec(sql);
    db.close();
    writeFileSync(join(dir, '.cleo', 'blobs', 'blobs', 'doc'), 'doc body');
    writeFileSync(
      join(dir, '.cleo', 'project-context.json'),
      JSON.stringify({ testing: { command: 'pnpm run test', affectedCommand: 'vitest run' } }),
    );
    return dir;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-mac-smoke-test-'));
    cli = join(root, 'stub-cli.cjs');
    writeFileSync(cli, STUB_CLI);
    globalDb = join(root, 'global.db');
    const db = new DatabaseSync(globalDb);
    db.exec('CREATE TABLE g (id INTEGER)');
    db.close();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('passes on a healthy store copy and records commands, store and CLI version', () => {
    const healthy = project(
      'healthy',
      'CREATE TABLE t (id INTEGER); CREATE VIEW v AS SELECT * FROM t;',
    );
    const out = join(root, 'out');
    const { passed, receipt } = smokeStores({
      cli,
      projects: [healthy],
      globalDb,
      out,
      sha: 'abc',
    });

    expect(passed).toBe(true);
    expect(receipt.result).toBe('pass');
    expect(receipt.cliVersion).toBe('0.0.0-stub');
    const run = receipt.projects[0];
    expect(run.store).toBe(join(healthy, '.cleo', 'cleo.db'));
    const argvs = run.commands.map((c) => c.argv.slice(1, 3).join(' '));
    expect(argvs).toEqual(
      expect.arrayContaining(['cancel T2102', 'done T2104', 'docs fetch', 'run --wait']),
    );
    // The session the smoke started binds the later steps.
    expect(readFileSync(join(out, 'healthy', '24.stdout'), 'utf8')).toContain('ses_stub');
    expect(JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')).passed).toBe(true);
    expect(readFileSync(join(out, 'SHA256SUMS'), 'utf8')).toContain('healthy/01.stdout');
    // The real store's test commands are untouched; only the copy is neutralised.
    const real = JSON.parse(readFileSync(join(healthy, '.cleo', 'project-context.json'), 'utf8'));
    expect(real.testing.command).toBe('pnpm run test');
  });

  it('fails (exit 1) when the copy cannot open or migrate', () => {
    const broken = project(
      'broken',
      'CREATE TABLE release_manifests (id INTEGER); CREATE VIEW releases_view AS SELECT * FROM release_manifests; DROP TABLE release_manifests;',
    );
    const out = join(root, 'out');
    const { passed, receipt } = smokeStores({ cli, projects: [broken], globalDb, out });

    expect(passed).toBe(false);
    expect(receipt.result).toBe('fail');
    const opened = receipt.projects[0].commands.find(
      (c) => c.argv.join(' ') === 'cleo session status',
    );
    expect(opened?.ok).toBe(false);
    expect(readFileSync(join(out, 'broken', '02.stderr'), 'utf8')).toMatch(/no such table/);
  });

  it('fails when any one project of several fails', () => {
    const healthy = project('healthy', 'CREATE TABLE t (id INTEGER);');
    const missing = join(root, 'no-store');
    const { passed, receipt } = smokeStores({
      cli,
      projects: [healthy, missing],
      globalDb,
      out: join(root, 'out'),
    });
    expect(receipt.projects.map((p) => p.passed)).toEqual([true, false]);
    expect(passed).toBe(false);
  });

  it('writes the receipt before cleanup and keeps the results when cleanup fails (T15548)', () => {
    const healthy = project('healthy', 'CREATE TABLE t (id INTEGER);');
    const out = join(root, 'out');
    const read = () => JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
    let atCleanup;
    const { passed } = smokeStores({
      cli,
      projects: [healthy],
      globalDb,
      out,
      remove: (sandbox) => {
        atCleanup = read();
        rmSync(sandbox, { recursive: true, force: true });
        return 'ENOTEMPTY';
      },
    });
    expect(atCleanup.passed).toBe(true);
    expect(passed).toBe(true);
    expect(read().projects[0]).toMatchObject({ passed: true, cleanupError: 'ENOTEMPTY' });
  });

  it('removes the sandbox only after a detached child exits (T15548)', () => {
    const late = join(root, 'late.cjs');
    const seen = join(root, 'seen');
    // Writes into the sandbox a second later, as the snapshot worker did.
    writeFileSync(
      late,
      `setTimeout(() => {
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(seen)}, process.argv[2] + '\\n' + fs.existsSync(process.argv[2]));
      }, 1000);`,
    );
    writeFileSync(
      cli,
      `if (process.argv[2] === 'session' && process.argv[3] === 'end') {
        require('node:child_process')
          .spawn(process.execPath, [${JSON.stringify(late)}, process.cwd()], { detached: true, stdio: 'ignore' })
          .unref();
      }
      ${STUB_CLI}`,
    );
    const healthy = project('healthy', 'CREATE TABLE t (id INTEGER);');
    const { receipt } = smokeStores({
      cli,
      projects: [healthy],
      globalDb,
      out: join(root, 'out'),
    });
    expect(receipt.projects[0].cleanupError).toBeNull();
    const [cwd, existed] = readFileSync(seen, 'utf8').split('\n');
    expect(existed).toBe('true');
    expect(existsSync(cwd)).toBe(false);
  });

  it('names a timeout even when the CLI turns SIGTERM into exit 1 (T15548)', () => {
    const slow = join(root, 'slow.cjs');
    writeFileSync(
      slow,
      "process.on('SIGTERM', () => process.exit(1)); setInterval(() => {}, 1000);",
    );
    const { results } = runSteps({
      cli: slow,
      env: { PATH: process.env.PATH },
      cwd: root,
      out: join(root, 'out'),
      steps: [{ argv: ['session', 'status'], timeoutMs: 1000 }],
    });
    expect(results[0]).toMatchObject({ ok: false, error: 'timed out after 1s, exit 1' });
  });

  it('records a closed budget as deferred, and still fails on a real failure of cleo run (T16434)', () => {
    const cli = join(root, 'closed.cjs');
    writeFileSync(
      cli,
      `console.log(JSON.stringify({ success: false, error: { message: 'not admitted' } }));
       process.exit(Number(process.env.STUB_EXIT));`,
    );
    const step = SMOKE_STEPS.find((s) => s.argv[0] === 'run');
    const run = (exit) =>
      runSteps({
        cli,
        env: { PATH: process.env.PATH, STUB_EXIT: String(exit) },
        cwd: root,
        out: join(root, 'out'),
        steps: [step],
      }).results[0];
    expect(run(75)).toMatchObject({
      ok: true,
      exit: 75,
      error: null,
      deferred: 'memory pressure',
    });
    expect(run(1)).toMatchObject({ ok: false, error: 'exit 1' });
    expect(run(1)).not.toHaveProperty('deferred');
    // cleo run gives up long before the step does, or 75 never arrives.
    const inner = Number(step.argv[step.argv.indexOf('--timeout') + 1]) * 1000;
    expect(inner).toBeLessThanOrEqual(60_000);
    expect(step.timeoutMs).toBeGreaterThanOrEqual(2 * inner);
  });

  it('takes doctor exit 2 for findings about task data only (T16481)', () => {
    const cli = join(root, 'doctor.cjs');
    writeFileSync(
      cli,
      'console.log(process.env.STUB_OUT); process.exit(Number(process.env.STUB_EXIT));',
    );
    const step = SMOKE_STEPS.find((s) => s.argv[0] === 'doctor');
    const run = (stdout, { exit = 2, steps = [step] } = {}) =>
      runSteps({
        cli,
        env: { PATH: process.env.PATH, STUB_OUT: stdout, STUB_EXIT: String(exit) },
        cwd: root,
        out: join(root, 'out'),
        steps,
      }).results[0];
    const report = (checks, success = true) => JSON.stringify({ success, data: { checks } });
    const store = { name: 'tasks_db', status: 'pass' };
    const cycles = { name: 'dependency_cycles', status: 'fail' };

    expect(run(report([store, cycles]))).toMatchObject({ ok: true, exit: 2, error: null });
    const sagas = { name: 'saga_hierarchy', status: 'fail' };
    expect(run(report([store, sagas]))).toMatchObject({ ok: true, exit: 2 });
    const { okExits: _, ...strict } = step;
    expect(run(report([store, cycles]), { steps: [strict] })).toMatchObject({
      ok: false,
      error: 'exit 2',
    });

    for (const name of ['tasks_db', 'agent_migration_conflicts', 'a_check_nobody_knows']) {
      const failing = report([store, cycles, { name, status: 'fail' }]);
      expect(run(failing)).toMatchObject({ ok: false, error: `doctor failed: ${name}` });
    }
    expect(run(report([cycles]))).toMatchObject({ ok: false });
    expect(run(report([store]))).toMatchObject({
      ok: false,
      error: 'exit 2, but the report names no failing check',
    });
    expect(run(JSON.stringify({ success: true }))).toMatchObject({ ok: false });
    expect(run(report([store], false))).toMatchObject({ ok: false, error: 'exit 2' });
    expect(run('not an envelope')).toMatchObject({ ok: false, error: 'exit 2' });
    expect(run(report([store]), { exit: 1 })).toMatchObject({ ok: false, error: 'exit 1' });
  });

  it('fails a step that succeeds over its budget, and budgets the first store open (T15691)', () => {
    const slow = join(root, 'slow-ok.cjs');
    writeFileSync(slow, 'setTimeout(() => console.log(JSON.stringify({ success: true })), 300);');
    const run = (budgetMs) =>
      runSteps({
        cli: slow,
        env: { PATH: process.env.PATH },
        cwd: root,
        out: join(root, 'out'),
        steps: [{ argv: ['session', 'status'], budgetMs }],
      }).results[0];
    expect(run(100)).toMatchObject({ ok: false, exit: 0 });
    expect(run(100).error).toMatch(/over its 0\.1s budget/);
    expect(run(60_000)).toMatchObject({ ok: true, error: null, load: expect.any(Number) });
    const firstOpen = SMOKE_STEPS.find((s) => s.argv.join(' ') === 'session status');
    expect(firstOpen?.budgetMs).toBe(60_000);
  });

  it('the sandbox environment takes the session-end snapshot inline (T15548)', () => {
    expect(sandboxEnvironment(join(root, 'sandbox')).CLEO_SESSION_END_SNAPSHOT).toBe('inline');
  });

  it('neutralizeTesting replaces both test commands with one that exits non-zero', () => {
    const dest = join(root, 'ctx', 'project-context.json');
    neutralizeTesting(join(root, 'absent.json'), dest);
    const testing = JSON.parse(readFileSync(dest, 'utf8')).testing;
    expect(testing.command).toContain(`process.exit(${DISABLED_TEST_EXIT})`);
    expect(testing.affectedCommand).toBe(testing.command);
    expect(existsSync(dest)).toBe(true);
  });
});
