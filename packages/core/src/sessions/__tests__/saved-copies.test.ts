/** Copies of files stay on this computer, one for each file, and can be forgotten (T16690). */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GLOBAL_HOME_RULES, scanSection } from '../../store/portable-bundle-scan.js';
import { bindTasksDomain, closeAllDatabases, getDb } from '../../store/sqlite.js';
import {
  forgetCopies,
  listSaves,
  readSavedState,
  savedStatesForResume,
  saveState,
} from '../save-state.js';
import { COPIES_FOLDER, saveCopy } from '../saved-copies.js';

let base: string;
let root: string;
let home: string;

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID'])
    vi.stubEnv(key, undefined);
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16690-')));
  home = join(base, 'home');
  root = join(base, 'one');
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_AGENT_ID', 'lead');
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: 'one', name: 'one' }),
  );
  writeFileSync(join(root, '.cleo', 'project-info.json'), '{"projectId":"one"}');
  await getDb(root);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeAllDatabases();
  rmSync(base, { recursive: true, force: true });
});

const keep = (path: string, text: string, sessionId = 's1', agent = 'helper') =>
  saveCopy({ root, path, text, agent, sessionId, kind: 'resume', harness: 'claude-code' });

/** Every file below a folder that holds the text. */
const holding = (folder: string, text: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text));

describe('copies of files', () => {
  it('keeps one current copy of a file across sessions, and none for the same text', async () => {
    const first = keep('/r/RESUME.md', 'one');
    expect(keep('/r/RESUME.md', 'one', 's2')).toEqual({ ...first, changed: false });
    const second = keep('/r/RESUME.md', 'two', 's2', 'other');
    keep('/r/TODO.md', 'todo');
    await saveState({ project: root, agent: 'lead', text: 'my state' });
    const { states, copies } = await listSaves(root);
    expect(states.map((state) => state.text)).toEqual(['my state']);
    expect(copies).toHaveLength(2);
    expect(copies.find((copy) => copy.text === 'two')).toMatchObject({
      id: second.id,
      agent: 'other',
      sessionId: 's2',
      revision: 2,
      replaces: first.id,
    });
    expect((await listSaves(root, { history: true })).copies).toHaveLength(3);
    expect(await listSaves(root, { taskId: 'T1', history: true })).toEqual({
      states: [],
      copies: [],
    });
    expect((await readSavedState(root, first.id))?.text).toBe('one');
  });

  it('shows real saves first on resume, and the copies apart', async () => {
    keep('/r/RESUME.md', 'a file', 's1', 'lead');
    keep('/r/TODO.md', 'of another agent');
    expect(await savedStatesForResume(root)).toEqual({
      copies: {
        count: 2,
        files: [expect.objectContaining({ path: '/r/RESUME.md' })],
        read: 'cleo save --list',
      },
    });
    await saveState({ project: root, agent: 'lead', text: 'my state' });
    expect(await savedStatesForResume(root, { brief: true })).toEqual({
      own: expect.objectContaining({ text: 'my state' }),
      copies: { count: 2, read: 'cleo save --list' },
    });
  });

  it('never leaves this computer: not in the store, a snapshot or a bundle', async () => {
    keep('/r/RESUME.md', 'only here');
    await closeAllDatabases();
    expect(holding(root, 'only here')).toEqual([]);
    const [file, ...more] = holding(home, 'only here');
    expect(more).toEqual([]);
    expect(file?.startsWith(join(home, COPIES_FOLDER))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(file ?? '').mode & 0o077).toBe(0);
    // The vault snapshot and the portable bundle take what this scan returns.
    writeFileSync(join(home, 'config.json'), '{}');
    const scan = scanSection(home, GLOBAL_HOME_RULES);
    const taken = [...scan.files, ...scan.sqlite, ...scan.secrets.map((secret) => secret.relPath)];
    expect(taken).toContain('config.json');
    expect(taken.filter((path) => path.startsWith(COPIES_FOLDER))).toEqual([]);
  });

  it('forgets one file or a folder, shows it first, and never touches a saved state', async () => {
    const { id } = keep('/r/a/RESUME.md', 'first text');
    keep('/r/a/RESUME.md', 'second text');
    keep('/r/ab/TODO.md', 'stays');
    // What an earlier version put into the store.
    const old = await saveState({
      project: root,
      agent: 'x',
      source: 'file:/r/a/result.txt',
      kind: 'notes',
      text: 'old row text',
    });
    const mine = await saveState({ project: root, agent: 'lead', text: 'my state' });
    const shown = await forgetCopies(root, { folder: '/r/a' });
    expect(shown).toMatchObject({ removed: false });
    expect(shown.copies).toHaveLength(3);
    expect((await listSaves(root)).copies).toHaveLength(3);

    const gone = await forgetCopies(root, { folder: '/r/a' }, { apply: true, who: 'lead' });
    expect(gone).toMatchObject({ removed: true, logCleared: true });
    expect(gone.copies.map((copy) => copy.path).sort()).toEqual([
      '/r/a/RESUME.md',
      '/r/a/RESUME.md',
      '/r/a/result.txt',
    ]);
    const { states, copies } = await listSaves(root, { history: true });
    expect(copies.map((copy) => copy.text)).toEqual(['stays']);
    expect(states.map((state) => state.id)).toEqual([mine.id]);
    expect(await readSavedState(root, id)).toBeNull();
    expect(await readSavedState(root, old.id)).toBeNull();
    await expect(forgetCopies(root, { id: mine.id }, { apply: true })).rejects.toThrow(
      'never removed',
    );
    const [left] = copies;
    await forgetCopies(root, { id: left?.id ?? '' }, { apply: true });
    expect((await listSaves(root)).copies).toEqual([]);

    const audit = readFileSync(join(root, '.cleo', 'audit', 'side-files.jsonl'), 'utf-8');
    expect(audit).toContain('/r/a/result.txt');
    expect(audit).toContain('"who":"lead"');
    await closeAllDatabases();
    for (const text of ['first text', 'second text', 'old row text']) {
      expect(holding(root, text)).toEqual([]);
      expect(holding(home, text)).toEqual([]);
    }
  });

  /** A row an earlier version put into the store. */
  const oldRow = () =>
    saveState({ project: root, agent: 'x', source: 'file:/r/a.txt', kind: 'notes', text: 'old' });

  it('removes nothing from a store with a change journal, and says why', async () => {
    await oldRow();
    const { id } = keep('/r/RESUME.md', 'a file');
    const { native } = await bindTasksDomain(root);
    native.exec('CREATE TABLE _sync_capture (seq INTEGER PRIMARY KEY)');
    await expect(forgetCopies(root, { folder: '/r' }, { apply: true })).rejects.toThrow(
      'Nothing was removed',
    );
    expect((await listSaves(root)).copies).toHaveLength(2);
    // A copy beside the store is in no journal.
    expect(await forgetCopies(root, { id }, { apply: true })).toMatchObject({ removed: true });
    expect((await listSaves(root)).copies).toHaveLength(1);
  });

  it('says so when another process keeps the text in the log of the store', async () => {
    await oldRow();
    const reader = new DatabaseSync(join(root, '.cleo', 'cleo.db'));
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM tasks_saved_records').get();
    try {
      const gone = await forgetCopies(root, { folder: '/r' }, { apply: true });
      expect(gone).toMatchObject({ removed: true, logCleared: false });
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
    }
  });

  it('cuts credentials and keeps no file that holds secrets', () => {
    const secret = `sk-ant-${'a'.repeat(40)}`;
    expect(keep('/r/RESUME.md', `key ${secret}`).masked).toBe(true);
    expect(holding(home, secret)).toEqual([]);
    expect(() => keep('/r/.env', 'A=1')).toThrow();
  });
});
