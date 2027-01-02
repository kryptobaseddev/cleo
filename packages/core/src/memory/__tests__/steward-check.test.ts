/**
 * Steward self-check (T15925): only declared files are repaired, every repair
 * is backed up, verified and undone when it fails, and one bad check never
 * stops the rest. Runs against temporary directories only.
 *
 * @task T15925
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCleoVersion } from '../../scaffold/ensure-config.js';
import { readStewardChecks, stewardCheckLines } from '../maintain-health.js';
import {
  defaultStewardChecks,
  runStewardChecks,
  STEWARD_REPAIR_BACKOFF_MS,
  STEWARD_REPAIR_MAX_ATTEMPTS,
  STEWARD_REPAIR_RESET_MS,
  type StewardCheck,
  type StewardCheckOptions,
} from '../steward-check.js';

let root: string;
let stateDir: string;
let target: string;
let clock: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleo-t15925-'));
  stateDir = join(root, 'state');
  target = join(root, 'shipped.json');
  clock = Date.now();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A check that wants `target` to read "good"; `apply` writes what it is given. */
function fileCheck(writes = 'good', extra: Partial<StewardCheck> = {}): StewardCheck {
  return {
    id: 'shipped',
    repair: 'auto',
    detect: async () =>
      existsSync(target) && readFileSync(target, 'utf8') === 'good'
        ? null
        : { message: 'shipped.json is damaged', fix: 'cleo upgrade', files: [target] },
    apply: async () => writeFileSync(target, writes),
    ...extra,
  };
}

/** Run the given checks with the test's clock, allowed to repair. */
function run(checks: StewardCheck[], options: StewardCheckOptions = {}) {
  return runStewardChecks({
    checks,
    stateDir,
    now: () => clock,
    repairRefusal: () => null,
    ...options,
  });
}

describe('repairs', () => {
  it('repairs a declared file, keeps its backup and says so', async () => {
    writeFileSync(target, 'damaged');
    const { checks } = await run([fileCheck()]);
    expect(checks).toEqual([
      { id: 'shipped', status: 'repaired', message: 'shipped.json is damaged' },
    ]);
    expect(readFileSync(target, 'utf8')).toBe('good');
    expect(readFileSync(join(stateDir, 'backups', 'shipped', '0'), 'utf8')).toBe('damaged');
    expect(stewardCheckLines(stateDir, clock)).toEqual([
      expect.stringContaining('CLEO repaired itself'),
    ]);
    expect(stewardCheckLines(stateDir, clock + 48 * 60 * 60 * 1000)).toEqual([]);
  });

  it.each(['damaged', null])('undoes a repair that does not help (before: %s)', async (before) => {
    if (before !== null) writeFileSync(target, before);
    const { checks } = await run([fileCheck('worse')]);
    expect(checks[0]).toMatchObject({ status: 'undone', fix: 'cleo upgrade' });
    expect(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(before);
    expect(stewardCheckLines(stateDir, clock)).toEqual([
      expect.stringMatching(/W_STEWARD_CHECK .*1 repair\(s\) undone.*fix: cleo upgrade/),
    ]);
  });

  it('undoes a repair that throws halfway', async () => {
    writeFileSync(target, 'damaged');
    const check = fileCheck('good', {
      apply: async () => {
        writeFileSync(target, 'half');
        throw new Error('disk full');
      },
    });
    expect((await run([check])).checks[0]?.message).toContain('disk full');
    expect(readFileSync(target, 'utf8')).toBe('damaged');
  });

  it('settles a repair the previous pass was killed in', async () => {
    writeFileSync(target, 'damaged');
    let written: string | undefined;
    const killed = fileCheck('good', {
      apply: async () => {
        writeFileSync(target, 'half');
        // What a kill at this point leaves on disk.
        written = readFileSync(join(stateDir, 'self-check.json'), 'utf8');
      },
    });
    await run([killed]);
    writeFileSync(target, 'half');
    writeFileSync(join(stateDir, 'self-check.json'), written ?? '');
    expect(readStewardChecks(stateDir).shipped?.pending).toBeDefined();

    // Still inside the backoff: the old content is back and nothing is retried.
    expect((await run([fileCheck()])).checks[0]?.status).toBe('found');
    expect(readFileSync(target, 'utf8')).toBe('damaged');
    expect(readStewardChecks(stateDir).shipped?.pending).toBeUndefined();

    // A good file written since the kill is kept, not replaced by the backup.
    writeFileSync(join(stateDir, 'self-check.json'), written ?? '');
    writeFileSync(target, 'good');
    expect((await run([fileCheck()])).checks[0]?.status).toBe('healthy');
    expect(readFileSync(target, 'utf8')).toBe('good');
  });

  it('backs off, stops after the last attempt, and starts over only after a healthy week', async () => {
    const apply = vi.fn(async () => writeFileSync(target, 'worse'));
    const check = fileCheck('', { apply });
    await run([check]);
    await run([check]);
    expect(apply).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 6; i++) {
      clock += STEWARD_REPAIR_BACKOFF_MS * 8;
      await run([check]);
    }
    expect(apply).toHaveBeenCalledTimes(STEWARD_REPAIR_MAX_ATTEMPTS);
    expect(stewardCheckLines(stateDir, clock)[0]).toContain('3 repair(s) undone');

    writeFileSync(target, 'good');
    await run([check]);
    expect(readStewardChecks(stateDir).shipped?.attempts).toBe(STEWARD_REPAIR_MAX_ATTEMPTS);
    clock += STEWARD_REPAIR_RESET_MS;
    await run([check]);
    expect(readStewardChecks(stateDir).shipped?.attempts).toBeUndefined();
  });

  it('counts a backup that fails as an attempt, so it backs off too', async () => {
    mkdirSync(target);
    const apply = vi.fn(async () => {});
    const detect = vi.fn(async () => ({ message: 'bad', fix: 'cleo upgrade', files: [target] }));
    const check = fileCheck('', { apply, detect });
    const first = (await run([check])).checks[0];
    expect(first).toMatchObject({ status: 'found', fix: 'cleo upgrade' });
    expect(first?.message).toContain('the backup failed');
    expect((await run([check])).checks[0]?.message).toBe('bad');
    expect(readStewardChecks(stateDir).shipped).toMatchObject({
      attempts: 1,
      repairError: expect.stringContaining('the backup failed'),
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it('does not undo a killed repair without permission', async () => {
    writeFileSync(target, 'half');
    const backups = join(stateDir, 'backups', 'shipped');
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, '0'), 'damaged');
    const pending = {
      dir: backups,
      cleoVersion: getCleoVersion(),
      files: [{ path: target, copy: '0' }],
    };
    writeFileSync(
      join(stateDir, 'self-check.json'),
      JSON.stringify({
        shipped: { attempts: 1, attemptedAt: new Date(clock).toISOString(), pending },
      }),
    );
    await run([fileCheck()], { repairRefusal: () => 'a worktree build' });
    expect(readFileSync(target, 'utf8')).toBe('half');
    expect(readStewardChecks(stateDir).shipped?.pending).toEqual(pending);
    await run([fileCheck()]);
    expect(readFileSync(target, 'utf8')).toBe('damaged');
    expect(readStewardChecks(stateDir).shipped?.pending).toBeUndefined();
  });

  it('never puts a backup of another CLEO version back over the files', async () => {
    writeFileSync(target, 'upgraded');
    const backups = join(stateDir, 'backups', 'shipped');
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, '0'), 'old');
    const files = [{ path: target, copy: '0' }];
    writeFileSync(
      join(stateDir, 'self-check.json'),
      JSON.stringify({ shipped: { pending: { dir: backups, cleoVersion: '0.0.1', files } } }),
    );
    await run([fileCheck('', { repair: 'report' })]);
    expect(readFileSync(target, 'utf8')).toBe('upgraded');
    expect(readStewardChecks(stateDir).shipped?.pending).toBeUndefined();
  });

  it('only reports without permission, for a report check, or for undeclared files', async () => {
    const apply = vi.fn(async () => {});
    const undeclared = async () => ({ message: 'm', fix: 'f' });
    for (const [check, repairRefusal] of [
      [fileCheck('', { apply }), () => 'a worktree build'],
      [fileCheck('', { apply, repair: 'report' }), () => null],
      [fileCheck('', { apply, detect: undeclared }), () => null],
    ] as const) {
      expect((await run([check], { repairRefusal })).checks[0]?.status).toBe('found');
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it('changes nothing in a dry run', async () => {
    writeFileSync(target, 'damaged');
    const { checks } = await run([fileCheck()], { dryRun: true });
    expect(checks[0]?.status).toBe('would-repair');
    expect(readFileSync(target, 'utf8')).toBe('damaged');
    expect(readdirSync(root)).toEqual(['shipped.json']);
  });
});

describe('the pass', () => {
  const healthy = (id: string, extra: Partial<StewardCheck> = {}): StewardCheck => ({
    id,
    repair: 'report',
    detect: async () => null,
    ...extra,
  });

  it('goes on after a check that throws, and does not call it a problem', async () => {
    const broken = healthy('broken', {
      detect: async () => {
        throw new Error('boom');
      },
    });
    const { checks } = await run([broken, healthy('next')]);
    expect(checks.map((c) => c.status)).toEqual(['inconclusive', 'healthy']);
    expect(stewardCheckLines(stateDir, clock)).toEqual([]);
  });

  it('stops at the budget and takes the longest unchecked first next time', async () => {
    const slow = (id: string) =>
      healthy(id, {
        intervalMs: 1000,
        detect: async () => {
          clock += 100;
          return null;
        },
      });
    const checks = [slow('a'), slow('b')];
    const first = await run(checks, { budgetMs: 100 });
    expect([first.checks.map((c) => c.id), first.remaining]).toEqual([['a'], ['b']]);
    const second = await run(checks, { budgetMs: 100 });
    expect(second.checks.map((c) => c.id)).toEqual(['b']);
    clock += 5000;
    expect((await run(checks)).checks.map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('lets the others run when one check uses the whole budget and throws', async () => {
    const throwing = healthy('throwing', {
      intervalMs: 1000,
      detect: async () => {
        clock += 100;
        throw new Error('busy');
      },
    });
    const checks = [throwing, healthy('starved', { intervalMs: 1000 })];
    expect((await run(checks, { budgetMs: 100 })).remaining).toEqual(['starved']);
    const second = await run(checks, { budgetMs: 100 });
    expect(second.checks.map((c) => c.id)).toEqual(['starved', 'throwing']);
  });

  it('never throws: an unusable state dir is reported', async () => {
    writeFileSync(stateDir, 'a file');
    expect((await run([healthy('a')])).error).toBeDefined();
  });
});

it('the default checks repair a missing schema and report a damaged store', async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('NEXUS_HOME', join(home, 'nexus'));
  const all = await defaultStewardChecks();
  expect(all.filter((c) => c.repair === 'auto').map((c) => c.id)).toEqual([
    'global_schemas',
    'global_templates',
  ]);

  // Listing the checks is part of a dry run, so it creates no store.
  expect(readdirSync(home)).toEqual([]);

  const schemas = all.filter((c) => c.id.startsWith('global_schemas'));
  const statuses = async () => (await run(schemas)).checks.map((c) => c.status);
  expect(await statuses()).toEqual(['repaired', 'healthy']);
  expect(await statuses()).toEqual(['healthy', 'healthy']);

  const newer = join(home, 'schemas', 'config.schema.json');
  writeFileSync(newer, JSON.stringify({ schemaVersion: '999.0.0' }));
  expect((await run(schemas)).checks).toMatchObject([
    { id: 'global_schemas', status: 'healthy' },
    { id: 'global_schemas_newer', status: 'found', fix: 'cleo self-update' },
  ]);
  expect(readFileSync(newer, 'utf8')).toContain('999.0.0');

  const store = all.filter((c) => c.id === 'global_store');
  for (const damaged of ['not a database '.repeat(1000), 'cut']) {
    writeFileSync(join(home, 'cleo.db'), damaged);
    expect((await run(store)).checks[0]).toMatchObject({
      status: 'found',
      fix: 'cleo doctor repair-store --global',
    });
  }
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a store it may not read is not called damaged',
  async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('NEXUS_HOME', join(home, 'nexus'));
    const store = (await defaultStewardChecks()).filter((c) => c.id === 'global_store');
    writeFileSync(join(home, 'cleo.db'), 'x'.repeat(4096));
    chmodSync(join(home, 'cleo.db'), 0o000);
    expect((await run(store)).checks[0]?.status).toBe('inconclusive');
    expect(stewardCheckLines(stateDir, clock)).toEqual([]);
  },
);

it('reads the project registry without opening the store for writing', async () => {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('NEXUS_HOME', join(home, 'nexus'));
  // The test setup pins every project to its own; here the registry decides.
  vi.stubEnv('CLEO_DIR', undefined);
  vi.stubEnv('CLEO_ROOT', undefined);
  const project = join(root, 'project');
  mkdirSync(join(project, '.cleo'), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(home, 'cleo.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE nexus_project_registry (project_path TEXT)');
  const insert = db.prepare('INSERT INTO nexus_project_registry VALUES (?)');
  for (const path of [project, join(root, 'gone')]) insert.run(path);
  db.close();
  const before = readFileSync(dbPath);
  const ids = (await defaultStewardChecks()).map((c) => c.id);
  expect(ids.filter((id) => id.startsWith('store_integrity:'))).toEqual([
    `store_integrity:${join(project, '.cleo', 'cleo.db')}`,
  ]);
  expect(readFileSync(dbPath).equals(before)).toBe(true);
});

it('a briefing names only its own project store', async () => {
  const damaged = (id: string): StewardCheck => ({
    id,
    repair: 'report',
    detect: async () => ({ message: `${id} is damaged`, fix: 'f' }),
  });
  await run([
    damaged('global_store'),
    damaged('store_integrity:/a/cleo.db'),
    damaged('store_integrity:/b/cleo.db'),
  ]);
  expect(stewardCheckLines(stateDir, clock)).toHaveLength(3);
  const lines = stewardCheckLines(stateDir, clock, '/a/cleo.db').join('\n');
  expect(lines).toContain('global_store');
  expect(lines).toContain('/a/cleo.db');
  expect(lines).not.toContain('/b/cleo.db');
});
