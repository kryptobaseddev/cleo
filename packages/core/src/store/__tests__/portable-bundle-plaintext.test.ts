/**
 * Where a bundle lies unencrypted while it is made or read (T16795): only in a
 * private scratch folder, which is gone at the end and which the next start of
 * CLEO removes after a kill.
 *
 * @task T16795
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getCleoScratchRoot } from '@cleocode/paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readScratchRecord, sweepScratch } from '../../paths.js';

/** What the test sees at the moment the plain archive is on disk. */
const seen = vi.hoisted(() => ({ plain: (_file: string): void => {} }));

vi.mock('../backup-crypto.js', async (original) => {
  const real = await original<typeof import('../backup-crypto.js')>();
  return {
    ...real,
    encryptFileStream: async (from: string, to: string, passphrase: string) => {
      seen.plain(from);
      await real.encryptFileStream(from, to, passphrase);
    },
    decryptFileStream: async (from: string, to: string, passphrase: string) => {
      await real.decryptFileStream(from, to, passphrase);
      seen.plain(to);
    },
  };
});

const { exportPortableBundle } = await import('../portable-bundle.js');
const { importPortableBundle } = await import('../portable-bundle-import.js');

let sandbox: string;
let project: string;
let out: string;
let home: string;
let config: string;

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-t16795-')));
  [project, out, home, config] = ['project', 'out', 'data/cleo', 'config'].map((name) => {
    const dir = path.join(sandbox, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }) as [string, string, string, string];
  fs.mkdirSync(path.join(project, '.cleo'));
  const db = new DatabaseSync(path.join(project, '.cleo', 'cleo.db'));
  db.exec(
    "CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT); INSERT INTO tasks_tasks VALUES ('T1', 'x')",
  );
  db.close();
});

afterEach(() => {
  seen.plain = () => {};
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const bundle = (): string => path.join(out, 'b.enc.cleobundle.tar.gz');
const doExport = () =>
  exportPortableBundle({
    scope: 'project',
    projectRoot: project,
    outputPath: bundle(),
    encrypt: true,
    passphrase: 'pw',
    label: 'b',
    cleoHome: home,
    configHome: config,
  });
const doImport = () =>
  importPortableBundle({
    bundlePath: bundle(),
    passphrase: 'pw',
    target: path.join(sandbox, 'restored'),
    cwd: sandbox,
    cleoHome: home,
    configHome: config,
  });

/** The scratch folder a file lies in; fails when it lies anywhere else. */
function privateFolderOf(file: string): string {
  const root = fs.realpathSync(getCleoScratchRoot());
  const rel = path.relative(root, fs.realpathSync(file));
  expect(rel.startsWith('..') || path.isAbsolute(rel)).toBe(false);
  const dir = path.join(root, rel.split(path.sep)[0] ?? '');
  if (process.platform !== 'win32') {
    expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  }
  return dir;
}

/** Leave the folder behind as a killed process would: a copy whose maker is gone. */
function leaveAsKilled(dir: string): string {
  const left = `${dir}-killed`;
  fs.cpSync(dir, left, { recursive: true });
  const record = readScratchRecord(`${dir}.json`);
  expect(record?.pid).toBe(process.pid);
  fs.writeFileSync(`${left}.json`, JSON.stringify({ ...record, pid: 2 ** 30 }));
  return left;
}

it.each([
  ['export', async () => {}, doExport],
  ['import', doExport, doImport],
] as const)('%s keeps the plain archive in a private folder and leaves none', async (_name, prepare, run) => {
  await prepare();
  const outside = fs.readdirSync(out);
  let dir = '';
  let left = '';
  seen.plain = (file) => {
    dir = privateFolderOf(file);
    left = leaveAsKilled(dir);
    // Nothing beside the bundle, nothing beside the CLEO home.
    expect(fs.readdirSync(out)).toEqual(outside);
    expect(fs.readdirSync(path.dirname(home))).toEqual(['cleo']);
  };
  await run();
  expect(dir).not.toBe('');
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readdirSync(out)).toEqual([path.basename(bundle())]);

  // A killed run: the next process that asks for a scratch folder sweeps it away.
  expect(fs.existsSync(left)).toBe(true);
  sweepScratch();
  expect(fs.existsSync(left)).toBe(false);
  expect(fs.existsSync(`${left}.json`)).toBe(false);
});

it('leaves nothing behind when the export fails half way', async () => {
  let dir = '';
  seen.plain = (file) => {
    dir = privateFolderOf(file);
    throw new Error('disk full');
  };
  await expect(doExport()).rejects.toThrow('disk full');
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readdirSync(out)).toEqual([]);
});
