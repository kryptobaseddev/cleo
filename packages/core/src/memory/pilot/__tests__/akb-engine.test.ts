/**
 * The vendored AKB engine and its loader (T16148). Each case runs the loader's
 * source in a Node process of its own, because Vitest replaces module loading.
 *
 * @task T16148
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const core = fileURLToPath(new URL('../../../../', import.meta.url));
const LOADER = 'src/memory/pilot/akb-engine.ts';
const ENGINE = 'vendor/akb/engine-file.mjs';
const BYTES = 1_227_916;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-akb-engine-'));
  dirs.push(dir);
  return dir;
}

/** A private copy of the loader, with the engine unless told otherwise. */
function fixture(withEngine = true): string {
  const root = tempDir();
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const file of withEngine ? [LOADER, ENGINE] : [LOADER]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(core, file), join(root, file));
  }
  return root;
}

/** Run `code` with `loadAkbEngine` of the package at `root`, in a new process. */
function run(root: string, code: string, cwd = root) {
  const loader = JSON.stringify(pathToFileURL(join(root, LOADER)).href);
  const script = `const { loadAkbEngine } = await import(${loader});\n${code}`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'], HOME: cwd },
  });
}

describe('vendored AKB engine (T16148)', () => {
  it('is the pinned file with its licence notices', () => {
    const bytes = readFileSync(join(core, ENGINE));
    expect(bytes.length).toBe(BYTES);
    expect(hash('sha256', bytes)).toBe(
      '0ec7e6a8110a675a898c7961d0b6bae6391d0debe60c8d477cf19ae415e87693',
    );
    const text = bytes.toString('utf8');
    for (const name of ['akb-core contributors', 'node_modules/ajv', 'node_modules/zod']) {
      expect(text).toContain(name);
    }
  });

  it('writes, reads, searches and reopens a store in a new folder', () => {
    const dir = tempDir();
    const result = run(
      core,
      `
      const { Akb, sqlite, AkbError } = await loadAkbEngine('akb');
      const actor = { id: 'pilot', kind: 'system', audience: 'internal', spaces: ['project:demo', 'main'] };
      const entry = {
        op: 'create', space: 'project:demo', key: 'notes.heron', kind: 'article',
        title: 'Heron notes', data: { body: 'The heron waits by the river.' },
      };
      let store = await Akb.open(sqlite('pilot.db'));
      const { status } = await store.submit(actor, { ops: [entry], reason: 'Synthetic test' });
      const index = await store.searchIndex(actor);
      await store.close();

      store = await Akb.open(sqlite('pilot.db', { readOnly: true }));
      const { data } = await store.get(actor, 'notes.heron');
      const hits = await store.search(actor, 'heron', { index });
      const problems = await store.verifyIntegrity();
      const denied = await store
        .submit({ ...actor, audience: 'nobody' }, { ops: [entry], reason: 'Synthetic test' })
        .catch((error) => error instanceof AkbError && error.code);
      await store.close();
      console.log(JSON.stringify({
        status, data, indexed: index !== null, keys: hits.map((hit) => hit.key), problems, denied,
      }));`,
      dir,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      status: 'published',
      data: { body: 'The heron waits by the river.' },
      indexed: true,
      keys: ['notes.heron'],
      problems: [],
      denied: 'DENIED',
    });
    expect(existsSync(join(dir, 'pilot.db'))).toBe(true);
  });

  it('refuses changed bytes before any of them run', () => {
    const root = fixture();
    const marker = join(root, 'ran');
    appendFileSync(
      join(root, ENGINE),
      `\nprocess.getBuiltinModule('fs').writeFileSync(${JSON.stringify(marker)}, '');\n`,
    );
    const result = run(root, "await loadAkbEngine('akb');");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('was changed and was not run');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs the bytes it checked, not a second read of the file', () => {
    const root = fixture();
    const result = run(
      root,
      `
      const { default: fs } = await import('node:fs');
      const { syncBuiltinESMExports } = await import('node:module');
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...rest) => {
        const bytes = read(path, ...rest);
        if (String(path).endsWith('/engine-file.mjs')) fs.writeFileSync(path, 'throw new Error("swapped");');
        return bytes;
      };
      syncBuiltinESMExports();
      console.log(typeof (await loadAkbEngine('akb')).Akb.open);`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('function');
    expect(readFileSync(join(root, ENGINE), 'utf8')).toBe('throw new Error("swapped");');
  });

  it.each([
    ['undefined', 'not set'],
    ["'sqlite'", 'sqlite'],
  ])('does not look for the file while brain.backend is %s', (backend, shown) => {
    // Without the file, any attempt to read it would give the other error.
    const result = run(fixture(false), `await loadAkbEngine(${backend});`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`The AKB memory pilot is off: brain.backend is ${shown}.`);
  });

  it('says that the published package leaves the file out', () => {
    const result = run(fixture(false), "await loadAkbEngine('akb');");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('The published package leaves it out');
  });

  it('is named by no other module of core', () => {
    const files = execFileSync(
      'git',
      ['grep', '-l', '--untracked', 'engine-file', '--', 'src', ':(exclude)*__tests__*'],
      { cwd: core, encoding: 'utf8' },
    );
    expect(files.trim().split('\n')).toEqual([LOADER]);
  });

  it('is not in the packed file list', () => {
    const out = execFileSync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
      {
        cwd: core,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const [report]: { files: { path: string; size: number }[] }[] = Object.values(JSON.parse(out));
    expect(report.files.map(({ path }) => path)).toContain('package.json');
    const shipped = report.files.filter(
      ({ path, size }) => /engine-file|^vendor/.test(path) || size === BYTES,
    );
    expect(shipped).toEqual([]);
  });
});
