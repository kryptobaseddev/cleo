/**
 * The newest backup that holds the tasks outlives every rotation, and beside it the
 * larger one from before a loss (T16817), whoever deletes: the count cap, the byte
 * cap, the session-end retention, `admin cleanup backups` and the legacy prune.
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeSourceLoader } from '../../__tests__/source-loader.js';
import { pruneLegacyBackups } from '../../doctor/legacy-backups.js';
import {
  createBackup,
  createGlobalBackup,
  keepBackup,
  listSystemBackups,
  releaseBackup,
  restoreBackupById,
} from '../../system/backup.js';
import { cleanupSystem } from '../../system/cleanup.js';
import {
  backupStampTime,
  droppedContentNotice,
  enforceBackupByteCap,
  forgetReleasedContent,
  formatBackupTimestamp,
  keepBackupSet,
  pinBackup,
  releaseBackupSet,
  removeDeadTempSnapshots,
  rotateBackupDir,
  unpinBackup,
  whyBackupStays,
} from '../backup-sidecar.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
  resolveDualScopeDbPath,
} from '../dual-scope-db.js';
import { planMigrationSnapshot, writeMigrationSnapshot } from '../pre-repair-snapshot.js';
import { restoreStoreSnapshot } from '../restore-store.js';
import { getDb, getNativeTasksDb, resetDbState } from '../sqlite.js';
import { listSqliteBackups, vacuumIntoBackup } from '../sqlite-backup.js';
import { createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

const DAY = 86_400_000;
const NOW = Date.now();

describe('rotation of made-up backups', () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    root = mkdtempSync(join(tmpdir(), 'cleo-last-content-'));
    dir = join(root, '.cleo', 'backups', 'sqlite');
    mkdirSync(dir, { recursive: true });
    vi.stubEnv('CLEO_HOME', join(root, 'home'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function store(path: string, tasks: number): void {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE tasks_tasks(id INTEGER)');
    for (let i = 0; i < tasks; i++) db.exec(`INSERT INTO tasks_tasks VALUES (${i})`);
    db.close();
  }
  /** A backup of `tasks` tasks, made `age` days ago; without a count in its record, as older versions wrote it. */
  function backup(age: number, tasks: number, type = 'snapshot', recorded?: object): string {
    const at = new Date(NOW - age * DAY);
    const backupId = `${type}-${formatBackupTimestamp(at)}`;
    store(join(dir, `cleo.db.${backupId}`), tasks);
    writeFileSync(
      join(dir, `${backupId}.meta.json`),
      JSON.stringify({
        backupId,
        type,
        timestamp: at.toISOString(),
        files: ['cleo.db'],
        ...recorded,
      }),
    );
    return backupId;
  }
  const left = (type = 'snapshot') =>
    readdirSync(dir)
      .filter((name) => name.startsWith(`cleo.db.${type}-`))
      .map((name) => name.slice('cleo.db.'.length))
      .sort();

  it('keeps one backup more, the newest with tasks, until they are back', () => {
    backup(30, 3);
    const good = backup(20, 4);
    const empty = [9, 8, 7, 6].map((age) => backup(age, 0));
    rotateBackupDir(dir, 3, 'snapshot');
    expect(left()).toEqual([good, ...empty.slice(1)]);

    const back = backup(5, 2);
    rotateBackupDir(dir, 3, 'snapshot');
    expect(left()).toEqual([...empty.slice(2), back]);
  });

  it('takes less than half of four or more for a loss, and any smaller drop for none', () => {
    for (const [had, has, kept] of [
      [60, 29, true],
      [60, 30, false],
      [19, 9, true],
      [19, 10, false],
      [4, 1, true],
      [3, 1, false],
      [1, 0, true],
    ] as const) {
      for (const name of readdirSync(dir)) rmSync(join(dir, name));
      const good = backup(20, had);
      for (const age of [3, 2, 1]) backup(age, has);
      rotateBackupDir(dir, 2, 'snapshot');
      expect(left().includes(good), `${had} to ${has}`).toBe(kept);
      expect(left()).toHaveLength(kept ? 3 : 2);
    }
  });

  it('keeps nineteen lost tasks when one new task and some more backups follow, and both when it is lost too', () => {
    const good = backup(20, 19);
    for (const age of [9, 8]) backup(age, 0);
    const [, , one] = [7, 6, 5].map((age) => backup(age, 1));
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(3);
    const empty = [3, 2, 1].map((age) => backup(age, 0));
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()).toEqual([good, one, ...empty.slice(1)]);
  });

  it('decides before the pass deletes: tasks lost in steps leave the last and the most, at every place', async () => {
    const steps = [100, 55, 30, 16, 9, 5, 3, 2, 1, 0, 0];
    const lay = () => {
      for (const name of readdirSync(dir)) rmSync(join(dir, name));
      return steps.map((tasks, i) => backup(200 - i * 5, tasks));
    };
    const places: Record<string, () => unknown> = {
      count: () => rotateBackupDir(dir, 2, 'snapshot'),
      bytes: () => enforceBackupByteCap(dir, 10_000),
      cleanup: () =>
        cleanupSystem(root, { target: 'backups', olderThan: new Date(NOW).toISOString() }),
      prune: () => pruneLegacyBackups(root, { dryRun: false, nowMs: NOW + 400 * DAY }),
    };
    for (const [place, run] of Object.entries(places)) {
      const ids = lay();
      await run();
      expect(left(), place).toContain(ids[0]);
      expect(left(), place).toContain(ids[8]);
      expect(left().length, place).toBeLessThan(5);
    }
  });

  it('lets the larger one go when it is released, never the newest with tasks', async () => {
    const large = backup(20, 100);
    const small = backup(10, 5);
    for (const id of [large, small]) releaseBackupSet(dir, id, 'deleted on purpose');
    expect(whyBackupStays(dir, small)?.larger).toBe(false);
    expect(whyBackupStays(dir, large)).toBe(null);
    for (const age of [3, 2, 1]) backup(age, 0);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(small);
    expect(left()).toHaveLength(3);

    const stamp = (age: number) => formatBackupTimestamp(new Date(NOW - age * DAY));
    store(join(dir, `tasks-${stamp(40)}.db`), 70);
    const notice = () => droppedContentNotice(dir, left().at(-1) ?? '');
    for (const id of left().slice(1, -1)) rmSync(join(dir, `cleo.db.${id}`));
    expect(await notice()).toContain(`cleo backup release session-end-${stamp(40)} --reason`);
    releaseBackupSet(dir, `session-end-${stamp(40)}`, 'deleted on purpose');
    expect(await notice()).not.toContain('release');
  });

  it('takes a time more than a day ahead for no time', () => {
    const ahead = backup(-400, 0);
    const bad = new Date(NOW + 400 * DAY);
    utimesSync(join(dir, `cleo.db.${ahead}`), bad, bad);
    const ids = [3, 2, 1].map((age) => backup(age, 5));
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()).toEqual(ids.slice(1));

    const name = (age: number) => `tasks-${formatBackupTimestamp(new Date(NOW - age * DAY))}.db`;
    for (const age of [-400, 2, 1]) store(join(dir, name(age)), 1);
    utimesSync(join(dir, name(-400)), bad, bad);
    expect(listSqliteBackups(root).map((one) => one.name)).toEqual([name(1), name(2), name(-400)]);
    const listed = listSystemBackups(root);
    expect(listed.at(-1)?.timestamp).toBe(bad.toISOString().replace(/\.\d+/, '.000'));
  });

  it('rotates past any number of damaged newer backups, but not the last sound one', () => {
    const good = backup(50, 7);
    for (let age = 40; age > 10; age--) {
      const file = join(dir, `cleo.db.${backup(age, 9, 'snapshot', { holds: { tasks: 9 } })}`);
      writeFileSync(file, readFileSync(file).fill(0xff, 4096));
    }
    rotateBackupDir(dir, 5, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(6);
  });

  it('does not clean up a kept backup with an older one whose id it begins with', async () => {
    const id = backup(20, 0);
    store(join(dir, `cleo.db.${id}-2`), 6);
    const timestamp = new Date(NOW - 19 * DAY).toISOString();
    writeFileSync(
      join(dir, `${id}-2.meta.json`),
      JSON.stringify({ backupId: `${id}-2`, type: 'snapshot', timestamp, files: ['cleo.db'] }),
    );
    await cleanupSystem(root, { target: 'backups', olderThan: new Date(NOW).toISOString() });
    expect(left()).toEqual([`${id}-2`]);
  });

  it('trusts no newer backup that is damaged, or of another project', () => {
    writeFileSync(
      join(root, '.cleo', 'project.json'),
      JSON.stringify({ schemaVersion: 1, id: 'a1722720-1e62-43dc-87a3-b103490afdaf', name: 'p' }),
    );
    const good = backup(20, 4);
    const foreign = backup(4, 9);
    writeFileSync(
      join(dir, `project-info.json.${foreign}`),
      JSON.stringify({ projectId: '11111111-2222-4333-8444-555555555555' }),
    );
    // Its record speaks of tasks, but its pages are gone.
    const damaged = join(dir, `cleo.db.${backup(3, 50, 'snapshot', { holds: { tasks: 50 } })}`);
    const bytes = readFileSync(damaged);
    writeFileSync(damaged, bytes.fill(0xff, 4096));
    for (const age of [2, 1]) backup(age, 0);
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()[0]).toBe(good);
    expect(left()).toHaveLength(3);
  });

  it('goes by the time in the record, not by the time of the file', () => {
    const ids = [4, 3, 2, 1].map((age) => backup(age, 5));
    ids.forEach((id, i) => {
      const at = new Date(NOW - (i + 1) * DAY);
      utimesSync(join(dir, `cleo.db.${id}`), at, at);
    });
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()).toEqual(ids.slice(2));
  });

  it('counts every name but that of a copy still being written', () => {
    const stays = (name: string) => {
      store(join(dir, name), 1);
      const why = whyBackupStays(dir, name.replace(/^(?:cleo|tasks)\.db\./, ''));
      rmSync(join(dir, name));
      return why !== null;
    };
    for (const name of [
      'cleo.db.snapshot-20260101-000000',
      'cleo.db.snapshot-20260101-000000-2',
      'cleo.db.snapshot-2026-05-12T00-33-56-575Z',
      'cleo.db.pre-restore-20260101-000000-1a2b3c4d-5e6f',
      'cleo.db.tmp-20260101-000000',
      'tasks.db.pre-migration.1767225600000',
      'cleo.db.by-hand',
    ])
      expect(stays(name), name).toBe(true);
    for (const name of [
      'cleo.db.tmp-4242',
      'cleo.db.tmp-4242-journal',
      'cleo.db.snapshot-20260101-000000.4242-1a2b3c4d.tmp',
      'cleo.db.snapshot-20260101-000000.4242-1a2b3c4d.tmp-journal',
      'cleo.db.pre-restore-20260101-000000-1a2b3c4d-5e6f-wal',
    ])
      expect(stays(name), name).toBe(false);

    // Nor does one take a place of the rotation.
    const ids = [2, 1].map((age) => backup(age, 5));
    writeFileSync(join(dir, `cleo.db.${ids[1]}.4242-1a2b3c4d.tmp-journal`), 'x');
    rotateBackupDir(dir, 2, 'snapshot');
    expect(left()).toEqual(expect.arrayContaining(ids));
  });

  it('dates a pin and a release without a record by the name, in a folder copied today', () => {
    const ids = [20, 10].map((age) => backup(age, 5, 'migration'));
    for (const id of ids) rmSync(join(dir, `${id}.meta.json`));
    const [pinned = '', released = ''] = ids;
    pinBackup(join(dir, `cleo.db.${pinned}`), 'migration', 'kept');
    unpinBackup(join(dir, `cleo.db.${released}`), 'migration', 'done');
    for (const id of ids)
      expect(JSON.parse(readFileSync(join(dir, `${id}.meta.json`), 'utf-8')).timestamp).toBe(
        backupStampTime(id.slice('migration-'.length)).toISOString(),
      );
  });

  it('holds against the byte cap, across kinds, and takes no room of the others', () => {
    const good = backup(20, 4, 'migration');
    const size = readFileSync(join(dir, `cleo.db.${good}`)).length;
    for (const age of [5, 4, 3, 2, 1]) backup(age, 0);
    const result = enforceBackupByteCap(dir, size * 3);
    expect(left('migration')).toEqual([good]);
    expect(left().length).toBeGreaterThan(1);
    expect(left().length).toBeLessThan(5);
    expect(result.kept.map(({ reason }) => reason).join()).toContain(
      'the newest backup that holds any: 4 task(s)',
    );
  });

  it('holds against a clean-up by age, which names it, and against the legacy prune', async () => {
    const older = backup(200, 4);
    const good = backup(120, 4);
    backup(100, 0);
    expect(pruneLegacyBackups(root, { dryRun: false, nowMs: NOW }).errors).toEqual([]);
    for (const id of [older, good]) {
      const at = new Date(NOW - 120 * DAY);
      utimesSync(join(dir, `cleo.db.${id}`), at, at);
    }
    pruneLegacyBackups(root, { dryRun: false, nowMs: NOW });
    expect(left()).toContain(good);
    expect(left()).not.toContain(older);

    const olderThan = new Date(NOW).toISOString();
    const cleaned = await cleanupSystem(root, { target: 'backups', olderThan });
    expect(cleaned.kept).toEqual([
      { id: good, reason: expect.stringContaining('the newest backup that holds any: 4 task(s)') },
    ]);
    expect(left()).toEqual([good]);
    expect(existsSync(join(dir, `${good}.meta.json`))).toBe(true);
  });
});

describe('random histories, judged by what lies on the disk', () => {
  /** Rows of each kind in a file, read without the code under test; none when it is damaged. */
  function rows(file: string, tables: readonly string[]): number[] {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const open = db;
      if (open.prepare('PRAGMA integrity_check').get()?.['integrity_check'] !== 'ok')
        return tables.map(() => 0);
      return tables.map((t) => Number(open.prepare(`SELECT count(*) AS n FROM ${t}`).get()?.['n']));
    } catch {
      return tables.map(() => 0);
    } finally {
      db?.close();
    }
  }

  for (const [store, tables, holdKeys, words] of [
    ['project', ['tasks_tasks'], ['tasks'], ['task(s)']],
    [
      'global',
      ['brain_observations', 'nexus_project_registry'],
      ['memory', 'projects'],
      ['memory entries', 'project(s)'],
    ],
  ] as const)
    it(`keeps the newest and the largest of each kind through every command: ${store}`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'cleo-random-backups-'));
      vi.stubEnv('CLEO_ROOT', undefined);
      vi.stubEnv('CLEO_DIR', undefined);
      vi.stubEnv('CLEO_HOME', join(root, 'home'));
      let seed = 20261231;
      const random = (n: number): number => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
        return Math.floor((seed / 0x80000000) * n);
      };
      const templates = new Map<string, string>();
      const write = (file: string, live: readonly number[]): void => {
        const key = live.join('-');
        let template = templates.get(key);
        if (template === undefined) {
          template = join(root, `template-${key}.db`);
          const db = new DatabaseSync(template);
          tables.forEach((table, i) => {
            db.exec(`CREATE TABLE ${table}(id INTEGER)`);
            for (let n = 0; n < (live[i] ?? 0); n++) db.exec(`INSERT INTO ${table} VALUES (${n})`);
          });
          db.close();
          templates.set(key, template);
        }
        copyFileSync(template, file);
      };
      try {
        for (let history = 0; history < 12; history++) {
          const home = join(root, `p${history}`);
          const dir = join(home, '.cleo', 'backups', 'sqlite');
          mkdirSync(dir, { recursive: true });
          let at = NOW - 300 * DAY;
          let live = tables.map(() => 100);
          const known = new Map<
            string,
            { id: string; at: number; rows: number[]; kept: boolean; givenUp: Set<number> }
          >();
          const byAge = () => [...known].sort(([, a], [, b]) => b.at - a.at);
          /** The larger copy from before a loss, by the rule as a person would read it. */
          const largerOf = (kind: number) => {
            const holders = byAge().filter(([, copy]) => (copy.rows[kind] ?? 0) > 0);
            const left = holders[0]?.[1].rows[kind] ?? 0;
            const before = holders.slice(1).filter(([, copy]) => {
              const had = copy.rows[kind] ?? 0;
              return had >= 4 && had > 2 * left && !copy.givenUp.has(kind);
            });
            return before.sort(([, a], [, b]) => (b.rows[kind] ?? 0) - (a.rows[kind] ?? 0))[0];
          };
          const check = async (what: string, run: () => unknown) => {
            await run();
            const there = readdirSync(dir);
            const newestFirst = byAge();
            tables.forEach((table, kind) => {
              const holders = newestFirst.filter(([, copy]) => (copy.rows[kind] ?? 0) > 0);
              const newest = holders[0];
              if (newest === undefined) return;
              const label = `history ${history}, ${what}, ${table}`;
              expect(there, label).toContain(newest[0]);
              const larger = largerOf(kind);
              if (larger !== undefined) expect(there, label).toContain(larger[0]);
            });
            for (const name of known.keys()) if (!there.includes(name)) known.delete(name);
          };
          for (let step = 0; step < 45; step++) {
            at += (1 + random(5 * 24)) * 3_600_000;
            const stamp = formatBackupTimestamp(new Date(at));
            const dice = random(100);
            if (dice < 25) {
              // Loss in one step or in several, growth, each kind on its own.
              const kind = random(tables.length);
              const now = live[kind] ?? 0;
              live = live.with(
                kind,
                [0, Math.floor(now / 2) + 1, Math.floor(now / 3), now + 1, now * 2, 40][
                  random(6)
                ] ?? 0,
              );
              if ((live[kind] ?? 0) > 200) live = live.with(kind, 200);
            } else if (dice < 70) {
              const type = ['snapshot', 'migration', 'session'][random(3)] ?? '';
              const id = `${type}-${stamp}`;
              const name = type === 'session' ? `tasks-${stamp}.db` : `cleo.db.${id}`;
              const file = join(dir, name);
              write(file, live);
              const damaged = random(12) === 0;
              if (damaged) writeFileSync(file, readFileSync(file).fill(0xff, 4096));
              if (type !== 'session')
                writeFileSync(
                  join(dir, `${id}.meta.json`),
                  JSON.stringify({
                    backupId: id,
                    type,
                    timestamp: new Date(at).toISOString(),
                    files: ['cleo.db'],
                    // Half of them have the count in their record, also of a copy damaged since.
                    ...(random(2) === 0
                      ? { holds: Object.fromEntries(holdKeys.map((key, i) => [key, live[i]])) }
                      : {}),
                  }),
                );
              known.set(name, {
                id: type === 'session' ? `session-end-${stamp}` : id,
                kept: false,
                givenUp: new Set(),
                at: Math.floor(at / 1000),
                rows: damaged ? tables.map(() => 0) : rows(file, tables),
              });
              if (type !== 'session')
                await check(`${step} rotate ${type}`, () =>
                  rotateBackupDir(dir, 1 + random(4), type),
                );
              if (type !== 'snapshot') continue;
              const said = (await droppedContentNotice(dir, id)) ?? '';
              for (const [, named, count, word] of said.matchAll(
                /(\S+) holds (\d+) (task\(s\)|memory entries|project\(s\))/g,
              )) {
                // `This backup holds …` speaks of the one just made.
                if (named === undefined || named === 'backup' || named === '(damaged)') continue;
                const copy = named.startsWith('session-end-')
                  ? `tasks-${named.slice('session-end-'.length)}.db`
                  : `cleo.db.${named}`;
                expect(existsSync(join(dir, copy)), said).toBe(true);
                const kind = words.findIndex((one) => one === word);
                expect(rows(join(dir, copy), tables)[kind], said).toBe(Number(count));
              }
            } else if (dice < 84) {
              // Some of: keep or release a backup, or restore, which ends every giving-up.
              const kind = random(tables.length);
              const all = [...known];
              const [, copy] = largerOf(kind) ?? all[random(all.length)] ?? [];
              if (copy === undefined) continue;
              for (let n = random(5); n >= 0; n--) {
                const what = random(4);
                if (what === 0) {
                  forgetReleasedContent(dir);
                  for (const [, one] of all) one.givenUp.clear();
                } else if (what === 1) {
                  keepBackupSet(dir, copy.id, 'risky work');
                  if (!copy.kept) copy.givenUp.clear();
                  copy.kept = true;
                } else {
                  const kinds = tables.map((_, i) => i).filter((i) => largerOf(i)?.[1] === copy);
                  releaseBackupSet(dir, copy.id, 'done');
                  if (!copy.kept) for (const one of kinds) copy.givenUp.add(one);
                  copy.kept = false;
                }
              }
              if (random(2) === 0) live = [...copy.rows];
            } else if (dice < 89)
              await check(`${step} byte cap`, () => enforceBackupByteCap(dir, 1 + random(60_000)));
            else if (dice < 95)
              await check(`${step} cleanup`, () =>
                cleanupSystem(home, {
                  target: 'backups',
                  olderThan: new Date(at - random(3) * 10 * DAY).toISOString(),
                }),
              );
            else
              await check(`${step} prune`, () =>
                pruneLegacyBackups(home, { dryRun: false, nowMs: NOW + 400 * DAY }),
              );
          }
        }
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    });
});

describe('backups of a real store', () => {
  let env: TestDbEnv;
  let dir: string;

  beforeEach(async () => {
    env = await createTestDb();
    dir = join(env.cleoDir, 'backups', 'sqlite');
  });
  afterEach(async () => {
    resetDbState();
    await env.cleanup();
  });

  const wipe = () => {
    const db = getNativeTasksDb(env.tempDir);
    if (!db) throw new Error('no native handle');
    db.exec('PRAGMA foreign_keys=OFF; DELETE FROM tasks_tasks; PRAGMA foreign_keys=ON');
  };

  it('says once that the tasks are gone, and keeps the backup that has them', async () => {
    await seedTasks(env.accessor, [{ id: 'T001', title: 'one', type: 'task' }]);
    const good = await createBackup(env.tempDir, { maxSnapshots: 2 });
    expect(good.dropped).toBeUndefined();
    expect(listSystemBackups(env.tempDir)[0]?.holds).toEqual({ tasks: 1 });
    wipe();
    const said: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++)
      said.push((await createBackup(env.tempDir, { maxSnapshots: 2 })).dropped);
    expect(said[0]).toContain(`${good.backupId} holds 1 task(s), kept from rotation`);
    expect(said[0]).toContain(`cleo restore backup --id ${good.backupId} --dry-run`);
    expect(said.slice(1)).toEqual([undefined, undefined, undefined]);
    expect(existsSync(join(dir, `cleo.db.${good.backupId}`))).toBe(true);
    expect(listSystemBackups(env.tempDir)).toHaveLength(3);
  });

  it('takes the end of a keep before a loss for no consent to it, and a restore for the end of one', async () => {
    const ids = ['T001', 'T002', 'T003', 'T004', 'T005'];
    await seedTasks(
      env.accessor,
      ids.map((id) => ({ id, title: `task ${id}`, type: 'task' })),
    );
    const lose = async () => {
      await getDb(env.tempDir);
      const db = getNativeTasksDb(env.tempDir);
      if (db === null) throw new Error('the store is not open');
      db.exec("PRAGMA foreign_keys=OFF; DELETE FROM tasks_tasks WHERE id <> 'T001'");
    };
    const adds = async () => {
      for (let i = 0; i < 4; i++) await createBackup(env.tempDir, { maxSnapshots: 2 });
      return existsSync(join(dir, `cleo.db.${backupId}`));
    };
    const { backupId } = await createBackup(env.tempDir, {});
    const release = () => releaseBackup(env.tempDir, { backupId, reason: 'done' });
    keepBackup(env.tempDir, { backupId, reason: 'risky work' });
    expect(release()).toMatchObject({ wasKept: true, stays: expect.stringContaining('5 task(s)') });
    await lose();
    expect(await adds()).toBe(true);

    // To end a keep after the loss gives nothing up either; to release it once more does.
    keepBackup(env.tempDir, { backupId, reason: 'looking' });
    expect(release().stays).toContain('Release it once more');
    expect(release().stays).toBeUndefined();
    resetDbState();
    await restoreStoreSnapshot({ projectRoot: env.tempDir, cwd: env.tempDir, backupId });
    await lose();
    expect(await adds()).toBe(true);
    expect(release()).toEqual({ backupId, kept: false, wasKept: false });
    expect(await adds()).toBe(false);
  });

  it('holds against the retention of the session-end snapshots', async () => {
    await seedTasks(env.accessor, [{ id: 'T001', title: 'one', type: 'task' }]);
    const made = await createBackup(env.tempDir, {});
    wipe();
    const empty = await createBackup(env.tempDir, {});
    const name = (age: number) => `tasks-${formatBackupTimestamp(new Date(NOW - age * DAY))}.db`;
    mkdirSync(dir, { recursive: true });
    // Lost in steps: the one task of the store was the last.
    copyFileSync(join(made.path, `cleo.db.${made.backupId}`), join(dir, name(60)));
    [100, 55, 30, 16, 9, 5, 3].forEach((tasks, i) => {
      const db = new DatabaseSync(join(dir, name(70 - i)));
      db.exec('CREATE TABLE tasks_tasks(id INTEGER)');
      for (let n = 0; n < tasks; n++) db.exec(`INSERT INTO tasks_tasks VALUES (${n})`);
      db.close();
    });
    for (const id of [made.backupId])
      for (const file of readdirSync(dir)) if (file.includes(id)) rmSync(join(dir, file));
    for (let age = 1; age < 30; age++)
      copyFileSync(join(empty.path, `cleo.db.${empty.backupId}`), join(dir, name(age)));
    await vacuumIntoBackup({ cwd: env.tempDir, mode: 'required' });
    const snapshots = readdirSync(dir).filter((file) => /^tasks-.*\.db$/.test(file));
    expect(snapshots).toContain(name(60));
    expect(snapshots).toContain(name(70));
    expect(snapshots).not.toContain(name(69));
    expect(snapshots.length).toBeLessThan(15);
  });

  it('keeps the global backup that holds the memory', async () => {
    const db = getDualScopeNativeDb(await openDualScopeDb('global'));
    db.exec(
      "INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at) VALUES ('O-1', 'discovery', 't', 'n', 'h', 'manual', 0.5, '2026-12-01 00:00:00')",
    );
    const good = await createGlobalBackup({ maxSnapshots: 2 });
    db.exec('DELETE FROM brain_observations');
    const said: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) said.push((await createGlobalBackup({ maxSnapshots: 2 })).dropped);
    expect(said[0]).toContain(`--scope global --id ${good.backupId}`);
    expect(said.slice(1)).toEqual([undefined, undefined]);
    expect(existsSync(join(good.path, `cleo.db.${good.backupId}`))).toBe(true);
  });

  describe.each([
    'project',
    'global',
  ] as const)('a copy of the %s store that got no name', (scope) => {
    let file: string;
    let folder: string;

    beforeEach(() => {
      file = resolveDualScopeDbPath(scope, env.tempDir);
      expect(file.startsWith(env.tempDir)).toBe(true);
      folder = join(dirname(file), 'backups', 'sqlite');
    });
    afterEach(() => _resetDualScopeDbCache());

    const handle = async () => {
      const db =
        scope === 'project'
          ? getNativeTasksDb(env.tempDir)
          : getDualScopeNativeDb(await openDualScopeDb('global'));
      if (!db) throw new Error('no native handle');
      return db;
    };
    const fill = async (n: number) => {
      if (scope === 'project')
        await seedTasks(env.accessor, [{ id: `T00${n}`, title: `task ${n}`, type: 'task' }]);
      else
        (await handle()).exec(
          `INSERT INTO brain_observations (id, type, title, narrative, content_hash, source_type, quality_score, created_at) VALUES ('O-${n}', 'discovery', 't', 'n', 'h${n}', 'manual', 0.5, '2026-12-01 00:00:00')`,
        );
    };
    const lose = async () =>
      scope === 'project' ? wipe() : (await handle()).exec('DELETE FROM brain_observations');
    const add = () =>
      scope === 'project'
        ? createBackup(env.tempDir, { maxSnapshots: 2 })
        : createGlobalBackup({ maxSnapshots: 2 });
    const unnamed = () => readdirSync(folder).filter((name) => /\.tmp-\d+$/.test(name));
    const table = scope === 'project' ? 'tasks_tasks' : 'brain_observations';
    const rows = (path: string) => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.['n']);
      } finally {
        db.close();
      }
    };

    it('does not stand for the good one when its process died, and the good one restores', async () => {
      await fill(1);
      const { backupId } = await add();
      const good = join(folder, `cleo.db.${backupId}`);
      // The real writer, killed after VACUUM INTO and before the rename.
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          pathToFileURL(writeSourceLoader(env.tempDir)).href,
          '--input-type=module',
          '-e',
          `import { DatabaseSync } from 'node:sqlite';
          import { planMigrationSnapshot, writeMigrationSnapshot } from ${JSON.stringify(new URL('../pre-repair-snapshot.ts', import.meta.url).href)};
          const file = ${JSON.stringify(file)};
          const db = new DatabaseSync(file);
          const exec = db.exec.bind(db);
          db.exec = (sql) => {
            exec(sql);
            if (sql.startsWith('VACUUM INTO')) process.kill(process.pid, 'SIGKILL');
          };
          writeMigrationSnapshot(db, planMigrationSnapshot(db, file), 'killed');`,
        ],
        { encoding: 'utf-8', timeout: 60_000 },
      );
      expect(unnamed(), child.stderr).toHaveLength(1);
      expect(rows(join(folder, unnamed()[0] ?? ''))).toBe(1);

      await lose();
      for (let i = 0; i < 4; i++) await add();
      expect(existsSync(good)).toBe(true);
      removeDeadTempSnapshots(folder);
      expect(unnamed()).toEqual([]);
      expect(existsSync(good)).toBe(true);

      resetDbState();
      _resetDualScopeDbCache();
      expect(rows(file)).toBe(0);
      await restoreBackupById(env.tempDir, { backupId, scope, cwd: env.tempDir });
      expect(rows(file)).toBe(1);
    }, 120_000);

    it('does not stand for the good one while another process rotates, and then it fails', async () => {
      await fill(1);
      const { backupId } = await add();
      await lose();
      for (let i = 0; i < 2; i++) await add();
      await fill(2);
      const db = await handle();
      const failing = {
        exec: (sql: string) => {
          db.exec(sql);
          expect(unnamed()).toHaveLength(1);
          rotateBackupDir(folder, 2, 'snapshot');
          throw new Error('database or disk is full');
        },
      } as Pick<DatabaseSync, 'exec'> as DatabaseSync;
      expect(() => writeMigrationSnapshot(failing, planMigrationSnapshot(db, file), 'x')).toThrow(
        'disk is full',
      );
      expect(unnamed()).toEqual([]);
      expect(rows(join(folder, `cleo.db.${backupId}`))).toBe(1);
    });
  });
});
