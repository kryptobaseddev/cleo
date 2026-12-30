/**
 * Goals set with `/goal` in Codex, read from a recording of its databases (T16652).
 *
 * @task T16652
 */

import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayHaveGoals } from '../../paths.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import {
  COPY_LIMIT_BYTES,
  codexActiveAt,
  codexGoalsAfter,
  pastedPaths,
  unreadCodexGoals,
} from '../codex-goal.js';
import { copyGoals } from '../copy.js';
import { copyGoalsNow, hasUnreadGoals } from '../copy-stamp.js';
import { currentGoal, goalsNotRead, goalTexts, listOpenGoals } from '../current.js';
import type { HarnessGoal } from '../harness-goal.js';
import { PASTED_LIMIT_BYTES } from '../pasted.js';
import { listGoals } from '../store.js';

/** Runs once, right before or after the journal of a database is copied. */
const atJournal = vi.hoisted(() => ({
  before: null as (() => void) | null,
  after: null as (() => void) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const copyFileSync: typeof actual.copyFileSync = (from, to, mode) => {
    const { before, after } = atJournal;
    const journal = String(from).endsWith('goals_1.sqlite-wal');
    if (journal) Object.assign(atJournal, { before: null, after: null });
    if (journal) before?.();
    actual.copyFileSync(from, to, mode);
    if (journal) after?.();
  };
  return { ...actual, default: { ...actual, copyFileSync }, copyFileSync };
});

const THREAD = '01a2c39a-0155-7662-a9ab-be49b85bd6ac';
const TEXT = 'Say the word blue once. Then the goal is complete.';
const STORE = 'store-1';
const [GOALS = '', STATE = ''] = readFileSync(
  new URL('./fixtures/codex-0.180.0.sql', import.meta.url),
  'utf8',
).split('\n-- state_5.sqlite\n');

let base: string;
let root: string;
let home: string;
let goals: DatabaseSync;
let state: DatabaseSync;

/** A database as a running Codex has it: open, with its last writes in the -wal file. */
function database(name: string, sql: string): DatabaseSync {
  const db = new DatabaseSync(join(home, name));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  db.exec(sql);
  return db;
}

const unread = (store = STORE, env: Record<string, string> = { CODEX_HOME: home }) =>
  unreadCodexGoals(root, store, { HOME: base, ...env });

/** Read, store and record what is new, as the copy does. */
function take(before: readonly HarnessGoal[] = []): HarnessGoal[] {
  const found = unread();
  expect(found.problem).toBeNull();
  const after = codexGoalsAfter(found, before);
  found.stored();
  return after;
}

/** Name, content and time of every file of Codex. */
const files = () =>
  readdirSync(home)
    .sort()
    .map((name) => {
      const path = join(home, name);
      const hash = createHash('sha256').update(readFileSync(path)).digest('hex');
      return `${name} ${hash} ${statSync(path).mtimeMs}`;
    });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16652-')));
  root = join(base, 'project');
  home = join(base, 'codex');
  mkdirSync(join(root, '.cleo'), { recursive: true });
  mkdirSync(home);
  vi.stubEnv('CLEO_HOME', join(base, 'cleo-home'));
  goals = database('goals_1.sqlite', GOALS);
  state = database('state_5.sqlite', STATE);
  state
    .prepare('UPDATE threads SET cwd = ?, rollout_path = ?')
    .run(root, join(base, 'rollout.jsonl'));
});

afterEach(() => {
  closeDb();
  goals.close();
  state.close();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** The project's folder with the environment every CLEO command reads. */
function asCommand(): void {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CODEX_SQLITE_HOME']) vi.stubEnv(key, undefined);
  vi.stubEnv('HOME', base);
  vi.stubEnv('CODEX_HOME', home);
}

describe('goals set in Codex, in the store and the list (T16652)', () => {
  beforeEach(asCommand);

  it('are listed at once, stored by the next copy, and stay when Codex is gone', async () => {
    goals.exec("UPDATE thread_goals SET status = 'active'");
    const before = files();
    expect(mayHaveGoals(root)).toBe(true);
    expect(await hasUnreadGoals(root)).toBe(true);
    await copyGoals(root);
    const [row] = await listGoals(root, { sessionId: null, agentId: null });
    expect(row).toMatchObject({
      intent: TEXT,
      status: 'active',
      goalKind: { kind: 'harness', harness: 'codex', harnessSessionId: THREAD },
      run: { usage: { tokenBudget: 90000, tokensUsed: 22531, secondsUsed: 7 } },
    });
    expect(await hasUnreadGoals(root)).toBe(false);
    expect(await copyGoals(root)).toEqual([]);
    expect(files()).toEqual(before);

    // Killed: its folder is gone, and nothing is lost.
    vi.stubEnv('CODEX_HOME', join(base, 'none'));
    expect(await listOpenGoals(root)).toMatchObject([
      {
        goal: 'codex:01a2c39a',
        title: TEXT,
        status: 'running',
        harness: 'codex',
        updatedAt: 1798577987998,
        usage: { tokenBudget: 90000, tokensUsed: 22531, secondsUsed: 7 },
        state: expect.stringMatching(/^judged by codex itself, no judged turn since /),
        continue: `cleo goal resume codex:01a2c39a; or in Codex: codex resume ${THREAD}`,
      },
    ]);
  });

  it.each([
    ['paused', 'paused in Codex, '],
    ['usage_limited', 'paused in Codex: the usage limit of the account was reached, '],
    ['budget_limited', 'budget_limited in Codex, '],
  ])('say that Codex does not drive one that is %s', async (status, said) => {
    await getDb(root);
    goals.prepare('UPDATE thread_goals SET status = ?').run(status);
    const [row] = await listOpenGoals(root);
    expect(row?.state?.startsWith(said), row?.state).toBe(true);
    expect(row?.state).toContain('not stored: cleo goal store');
    expect(await currentGoal(root)).toMatchObject({
      text: TEXT,
      line: expect.stringMatching(/^OWNER GOAL Say the word blue once.* \| codex:01a2c39a \| /),
    });
  });

  it('are found when only the databases are elsewhere', async () => {
    vi.stubEnv('CODEX_HOME', undefined);
    expect(await hasUnreadGoals(root)).toBe(false);
    vi.stubEnv('CODEX_SQLITE_HOME', home);
    expect(await hasUnreadGoals(root)).toBe(true);
  });

  it('leave out only what cannot be read, and say so', async () => {
    goals.exec("UPDATE thread_goals SET status = 'active'");
    await copyGoals(root);
    writeFileSync(join(home, 'goals_2.sqlite'), 'broken, and longer than a header'.repeat(9));
    expect(await listOpenGoals(root)).toMatchObject([{ goal: 'codex:01a2c39a' }]);
    const said = expect.stringMatching(/^Codex goals could not be read: ./);
    expect(await goalsNotRead(root)).toEqual([said]);
    expect(await copyGoalsNow(root)).toEqual(said);
    // What stays unreadable starts no copy at every command.
    expect(await hasUnreadGoals(root)).toBe(false);
  });
});

describe('a goal whose words Codex keeps in files (T16689)', () => {
  const NAME = `codex:${THREAD.slice(0, 8)}`;
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  let first: string;
  let second: string;

  beforeEach(() => {
    asCommand();
    const folder = (n: number) => {
      const at = join(home, 'attachments', `0a1b2c3d-0000-4000-8000-00000000000${n}`);
      mkdirSync(at, { recursive: true });
      return at;
    };
    first = join(folder(1), 'pasted-text-1.txt');
    second = join(folder(2), 'goal-objective.md');
    writeFileSync(first, 'Paint the made-up house blue.\n  Two coats.\n');
    writeFileSync(second, 'Then plant a tree.');
  });

  const set = (text: string) => {
    goals.prepare("UPDATE thread_goals SET objective = ?, status = 'paused'").run(text);
    return text;
  };
  const one = () => set(`pasted text file: ${first}. Read this file before continuing.`);
  const words = async () => (await goalTexts(root, NAME))[0]?.text ?? '';

  it('finds the files both programs of Codex name, and no other path', () => {
    const spaced =
      '/Users/x/Application Support/codex/attachments/0a1b2c3d-0000-4000-8000-000000000003';
    expect(pastedPaths(one())).toEqual([first]);
    expect(
      pastedPaths(`Read the Codex goal objective file at ${second} before continuing.`),
    ).toEqual([second]);
    expect(
      pastedPaths(
        `See: /etc/hosts. image file: ${spaced}/image-1.png pasted text file: ${spaced}/Pasted text.txt. Read this file before continuing. pasted text file: ${first}. Read this file before continuing.`,
      ),
    ).toEqual([`${spaced}/Pasted text.txt`, first]);
    expect(pastedPaths('Read /etc/passwd, /tmp/attachments/notes.txt and fix: /src/a.txt')).toEqual(
      [],
    );
  });

  it('keeps the text of one file word for word when the file is gone', async () => {
    const text = one();
    const body = readFileSync(first, 'utf8');
    // Before any copy the words come from the disk.
    await getDb(root);
    expect(await words()).toContain(body);
    await copyGoals(root);
    const [row] = await listGoals(root, { sessionId: null, agentId: null });
    expect(row).toMatchObject({
      intent: text,
      files: [{ path: 'pasted/1.txt', bytes: Buffer.byteLength(body), sha256: hash(body) }],
    });
    rmSync(first);
    expect(await words()).toBe(
      `${text}\n\n--- file 1 of 1 of this goal: ${first}; sha256 ${hash(body)} ---\n${body}`,
    );
    expect((await listOpenGoals(root))[0]).not.toHaveProperty('wordsMissing');
  });

  it('keeps two files, and names one that is missing until it is back', async () => {
    rmSync(second);
    set(
      `Do both. pasted text file: ${first}. Read this file before continuing. pasted text file: ${second}. Read this file before continuing.`,
    );
    await copyGoals(root);
    expect(await words()).toContain(`file 2 of 2 of this goal: ${second}; the file is gone`);
    expect((await listOpenGoals(root))[0]).toMatchObject({
      wordsMissing: [`${second}: the file is gone`],
    });
    expect(await hasUnreadGoals(root)).toBe(false);
    writeFileSync(second, 'Then plant a tree.');
    expect(await hasUnreadGoals(root)).toBe(true);
    await copyGoals(root);
    rmSync(first);
    rmSync(second);
    expect(await words()).toMatch(/Two coats\.[\s\S]*Then plant a tree\.$/);
  });

  it('keeps the first words when the file changes, and says so', async () => {
    one();
    await copyGoals(root);
    writeFileSync(first, 'Something else, and longer than the words that stood here before.');
    await copyGoals(root);
    expect(await words()).toMatch(/the file changed since; these are the words CLEO stored first/);
    expect(await words()).toContain('Two coats.');
  });

  it('completes a goal an older CLEO stored without its words', async () => {
    one();
    rmSync(first);
    await copyGoals(root);
    writeFileSync(first, 'Paint the made-up house blue.');
    // The cache of that CLEO knows nothing of such files.
    const cache = join(root, '.cleo', 'cache', 'codex-goals.json');
    const seen = JSON.parse(readFileSync(cache, 'utf8'));
    for (const place of Object.values<{ pasted?: object }>(seen)) delete place.pasted;
    writeFileSync(cache, JSON.stringify(seen));
    await copyGoals(root);
    rmSync(first);
    expect(await words()).toContain('Paint the made-up house blue.');
  });

  it('completes a goal Codex replaced before the update, with no other goal to read', async () => {
    const text = one();
    rmSync(first);
    await copyGoals(root);
    set('A plain goal without any file');
    await copyGoals(root);
    writeFileSync(first, 'Paint the made-up house blue.');
    const cache = join(root, '.cleo', 'cache', 'codex-goals.json');
    const seen = JSON.parse(readFileSync(cache, 'utf8'));
    for (const place of Object.values<{ pasted?: object }>(seen)) delete place.pasted;
    writeFileSync(cache, JSON.stringify(seen));
    expect(await hasUnreadGoals(root)).toBe(true);
    await copyGoals(root);
    expect(await hasUnreadGoals(root)).toBe(false);
    const rows = await listGoals(root, { sessionId: null, agentId: null });
    expect(rows.find(({ intent }) => intent === text)?.files).toMatchObject([
      { path: 'pasted/1.txt', sha256: hash('Paint the made-up house blue.') },
    ]);
  });

  it('stores no secret, and names the limit of size', async () => {
    writeFileSync(first, 'password: made-up-hunter2\nPaint the house.');
    one();
    await copyGoals(root);
    expect(await words()).toMatch(/password: \[REDACTED\]\nPaint the house\.$/);
    writeFileSync(second, 'x'.repeat(PASTED_LIMIT_BYTES + 1));
    set(`Read the Codex goal objective file at ${second} before continuing.`);
    await copyGoals(root);
    expect(await words()).toContain(`more than the ${PASTED_LIMIT_BYTES} CLEO keeps`);
  });
});

describe('goals set in Codex (T16652)', () => {
  it('gives the full text, state, limits and last turn, and changes no file of Codex', () => {
    const before = files();
    expect(before.map((line) => line.split(' ')[0])).toContain('goals_1.sqlite-wal');
    expect(take()).toEqual([
      {
        id: expect.stringMatching(new RegExp(`^codex:${THREAD}:[0-9a-f]{12}$`)),
        sessionId: THREAD,
        text: TEXT,
        run: {
          status: 'complete',
          engineRevision: 0,
          turn: 0,
          harness: 'codex',
          harnessSessionId: THREAD,
          criteria: [],
          next: null,
          startedAt: 1798577980615,
          updatedAt: 1798577987998,
          endedBy: null,
          usage: { tokenBudget: 90000, tokensUsed: 22531, secondsUsed: 7 },
        },
      },
    ]);
    expect(files()).toEqual(before);
  });

  it('is unread until it is stored, and again for another store or after a turn', () => {
    expect(unread().rows).toHaveLength(1);
    expect(unread().rows).toHaveLength(1);
    unread().stored();
    expect(unread().rows).toEqual([]);
    expect(unread('store-2').rows).toHaveLength(1);
    goals.exec("UPDATE thread_goals SET status = 'active', updated_at_ms = updated_at_ms + 1");
    expect(take()).toMatchObject([{ run: { status: 'running' } }]);
    expect(unread().rows).toEqual([]);
  });

  it.each([
    ['active', 'running'],
    ['paused', 'paused'],
    ['blocked', 'blocked'],
    ['usage_limited', 'paused'],
    ['budget_limited', 'budget_limited'],
    ['complete', 'complete'],
  ])('reads the state %s as %s', (codex, cleo) => {
    goals.prepare('UPDATE thread_goals SET status = ?').run(codex);
    expect(take()[0]?.run.status).toBe(cleo);
  });

  it('leaves out the goals of other projects, and finds one below the project', () => {
    const other = join(base, 'other');
    mkdirSync(join(other, '.cleo'), { recursive: true });
    state.prepare('UPDATE threads SET cwd = ?').run(other);
    expect(unread().rows).toEqual([]);
    rmSync(join(root, '.cleo', 'cache'), { recursive: true });
    mkdirSync(join(root, 'packages', 'shop'), { recursive: true });
    state.prepare('UPDATE threads SET cwd = ?').run(join(root, 'packages', 'shop'));
    expect(unread().rows).toHaveLength(1);
  });

  it.each([
    'before',
    'after',
  ] as const)('reads the new state when the last session closes %s the journal is copied', (when) => {
    goals.exec("UPDATE thread_goals SET status = 'active'");
    atJournal[when] = () => {
      goals.exec("UPDATE thread_goals SET status = 'paused'");
      // The last connection moves the journal into the database and removes it.
      goals.close();
    };
    const [goal] = take();
    goals = new DatabaseSync(join(home, 'goals_1.sqlite'));
    expect(goal?.run.status).toBe('paused');
  });

  it('finds a session in a linked worktree that has no .cleo of its own', () => {
    const linked = join(base, 'linked');
    const meta = join(root, '.git', 'worktrees', 'linked');
    mkdirSync(meta, { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(meta, 'commondir'), '../..\n');
    writeFileSync(join(meta, 'gitdir'), `${join(linked, '.git')}\n`);
    writeFileSync(join(linked, '.git'), `gitdir: ${meta}\n`);
    writeFileSync(
      join(root, '.cleo', 'project-info.json'),
      JSON.stringify({ projectId: 'b4dc1054-2283-40e9-9adf-534bb17791be' }),
    );
    state.prepare('UPDATE threads SET cwd = ?').run(linked);
    expect(unread().rows).toHaveLength(1);
  });

  it('knows a removed worktree by its origin, and leaves out a folder that is gone without one', () => {
    mkdirSync(join(root, '.git'));
    writeFileSync(
      join(root, '.git', 'config'),
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@example.com:a/shop.git\n\tfetch = x\n[branch "main"]\n\tremote = origin\n',
    );
    const place = state.prepare('UPDATE threads SET cwd = ?, git_origin_url = ?');
    place.run(join(base, 'gone'), 'git@example.com:a/other.git');
    expect(unread()).toMatchObject({ rows: [], problem: null });
    rmSync(join(root, '.cleo', 'cache'), { recursive: true });
    place.run(join(base, 'gone'), 'git@example.com:a/shop.git');
    expect(unread().rows).toHaveLength(1);
  });

  it('asks again about a folder that was no project yet', () => {
    const parent = join(base, 'later');
    root = join(parent, 'project');
    mkdirSync(root, { recursive: true });
    state.prepare('UPDATE threads SET cwd = ?').run(join(parent, 'work'));
    mkdirSync(join(parent, 'work'));
    expect(unread().rows).toEqual([]);
    rmSync(join(parent, 'work'), { recursive: true });
    // The same thread, once its folder is in the project.
    mkdirSync(join(root, '.cleo'), { recursive: true });
    symlinkSync(root, join(parent, 'work'));
    expect(unread().rows).toHaveLength(1);
  });

  it('says that the sessions are missing, each time, and still gives what it knows', () => {
    take();
    state.close();
    for (const name of readdirSync(home).filter((file) => file.startsWith('state_')))
      rmSync(join(home, name));
    goals.exec("UPDATE thread_goals SET updated_at_ms = updated_at_ms + 1, status = 'active'");
    goals.exec(
      "INSERT INTO thread_goals SELECT 'other', goal_id, objective, status, token_budget, 0, 0, 1, 1 FROM thread_goals",
    );
    const said = {
      rows: [{ threadId: THREAD }],
      problem: expect.stringMatching(
        /^Codex goals could not be read: .* no database of its sessions/,
      ),
    };
    expect(unread()).toMatchObject(said);
    unread().stored();
    expect(unread()).toMatchObject({ ...said, rows: [] });
    state = database('state_5.sqlite', STATE);
  });

  it('does not copy again for a thread Codex deleted, until its sessions change', () => {
    state.exec('DELETE FROM threads');
    expect(unread().rows).toEqual([]);
    let copies = 0;
    atJournal.after = () => copies++;
    expect(unread().rows).toEqual([]);
    expect(copies).toBe(0);
    atJournal.after = null;
  });

  it('looks for a thread again that Codex did not know yet', () => {
    state.exec("UPDATE threads SET id = 'later'");
    expect(unread().rows).toEqual([]);
    state.prepare('UPDATE threads SET id = ?').run(THREAD);
    expect(unread().rows).toHaveLength(1);
  });

  it('keeps a cleared goal open, and one another text replaced as history', () => {
    goals.exec("UPDATE thread_goals SET status = 'active'");
    const first = take();
    goals.exec("UPDATE thread_goals SET objective = 'Say red.', updated_at_ms = updated_at_ms + 1");
    const second = take(first);
    expect(second).toMatchObject([
      { text: TEXT, run: { status: 'superseded' } },
      { text: 'Say red.', run: { status: 'running' } },
    ]);
    goals.exec('DELETE FROM thread_goals');
    expect(take(second)).toMatchObject([
      { text: 'Say red.', run: { status: 'aborted', endedBy: 'unknown' } },
    ]);
  });

  it('keeps an end by CLEO until the owner sets the goal again', () => {
    goals.exec("UPDATE thread_goals SET status = 'active'");
    const [goal] = take();
    if (!goal) throw new Error('no goal');
    const ended = { by: 'owner', at: goal.run.startedAt + 1, reason: null, revision: 0 };
    const before = [{ ...goal, run: { ...goal.run, ended } }];
    goals.exec('UPDATE thread_goals SET updated_at_ms = updated_at_ms + 1');
    expect(take(before)[0]?.run.ended).toEqual(ended);
    goals.exec('UPDATE thread_goals SET created_at_ms = created_at_ms + 2');
    goals.exec('UPDATE thread_goals SET updated_at_ms = updated_at_ms + 1');
    expect(take(before)[0]?.run).not.toHaveProperty('ended');
  });

  it('reads the newest database of Codex, and says when it cannot be read', () => {
    writeFileSync(
      join(home, 'goals_10.sqlite'),
      'not a database, and longer than a header'.repeat(9),
    );
    expect(unread()).toMatchObject({
      rows: [],
      problem: expect.stringMatching(/^Codex goals could not be read: ./),
    });
    // A sparse file: no such amount of bytes is written.
    truncateSync(join(home, 'goals_10.sqlite'), COPY_LIMIT_BYTES + 1);
    expect(unread().problem).toMatch(/was not read: it has \d+ bytes/);
    rmSync(join(home, 'goals_10.sqlite'));
    expect(unread().rows).toHaveLength(1);
  });

  it.each(['"', "'"])('follows sqlite_home from the home of an account (%s)', (quote) => {
    // As Orca writes it: one home per account, one place for the databases.
    const account = join(base, 'account');
    mkdirSync(account);
    writeFileSync(join(account, 'goals_1.sqlite'), 'an old state nobody may read');
    writeFileSync(
      join(account, 'config.toml'),
      `sqlite_home = ${quote}${home}${quote} # shared\nmodel = "m"\n[other]\nsqlite_home = "/x"\n`,
    );
    expect(unread(STORE, { CODEX_HOME: account })).toMatchObject({
      rows: [{ threadId: THREAD }],
      problem: null,
    });
    expect(
      unread(STORE, { CODEX_HOME: join(base, 'none'), CODEX_SQLITE_HOME: home }).rows,
    ).toHaveLength(1);
  });

  it('reads the usual place too, and one broken place never hides the other', () => {
    const usual = join(base, '.codex');
    mkdirSync(usual);
    writeFileSync(join(usual, 'goals_1.sqlite'), 'broken, and longer than a header'.repeat(9));
    expect(unread()).toMatchObject({
      rows: [{ threadId: THREAD }],
      problem: expect.stringMatching(/^Codex goals could not be read: ./),
    });
  });

  it('knows when the session last wrote, and finds nothing without Codex', () => {
    take();
    expect(codexActiveAt(root, THREAD)).toBe(0);
    writeFileSync(join(base, 'rollout.jsonl'), '{}\n');
    expect(codexActiveAt(root, THREAD)).toBe(statSync(join(base, 'rollout.jsonl')).mtimeMs);
    expect(unread(STORE, { CODEX_HOME: join(base, 'none') })).toMatchObject({
      rows: [],
      problem: null,
    });
  });
});
