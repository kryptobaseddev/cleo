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
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COPY_LIMIT_BYTES,
  codexActiveAt,
  codexGoalsAfter,
  unreadCodexGoals,
} from '../codex-goal.js';
import type { HarnessGoal } from '../harness-goal.js';

const THREAD = '01a2c39a-0155-7662-a9ab-be49b85bd6ac';
const TEXT = 'Say the word blue once. Then the goal is complete.';
const STORE = 'store-1';
const [GOALS = '', STATE = ''] = readFileSync(
  new URL('./fixtures/codex-0.180.0.sql', import.meta.url),
  'utf8',
).split('-- state_5.sqlite');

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

const unread = (store = STORE) => unreadCodexGoals(root, store, { CODEX_HOME: home });

/** Read, store and record what is new, as the copy does. */
function take(before: readonly HarnessGoal[] = []): HarnessGoal[] {
  const found = unread();
  if (!found) return [];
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
  goals.close();
  state.close();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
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
    expect(unread()?.rows).toHaveLength(1);
    expect(unread()?.rows).toHaveLength(1);
    unread()?.stored();
    expect(unread()).toBeNull();
    expect(unread('store-2')?.rows).toHaveLength(1);
    goals.exec("UPDATE thread_goals SET status = 'active', updated_at_ms = updated_at_ms + 1");
    expect(take()).toMatchObject([{ run: { status: 'running' } }]);
    expect(unread()).toBeNull();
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
    expect(unread()).toBeNull();
    rmSync(join(root, '.cleo', 'cache'), { recursive: true });
    mkdirSync(join(root, 'packages', 'shop'), { recursive: true });
    state.prepare('UPDATE threads SET cwd = ?').run(join(root, 'packages', 'shop'));
    expect(unread()?.rows).toHaveLength(1);
  });

  it('looks for a thread again that Codex did not know yet', () => {
    state.exec("UPDATE threads SET id = 'later'");
    expect(unread()).toBeNull();
    state.prepare('UPDATE threads SET id = ?').run(THREAD);
    expect(unread()?.rows).toHaveLength(1);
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
    expect(() => unread()).toThrow();
    // A sparse file: no such amount of bytes is written.
    truncateSync(join(home, 'goals_10.sqlite'), COPY_LIMIT_BYTES + 1);
    expect(() => unread()).toThrow(/was not read: it has \d+ bytes/);
    rmSync(join(home, 'goals_10.sqlite'));
    expect(unread()?.rows).toHaveLength(1);
  });

  it('knows when the session last wrote, and finds nothing without Codex', () => {
    take();
    expect(codexActiveAt(root, THREAD)).toBe(0);
    writeFileSync(join(base, 'rollout.jsonl'), '{}\n');
    expect(codexActiveAt(root, THREAD)).toBe(statSync(join(base, 'rollout.jsonl')).mtimeMs);
    expect(unreadCodexGoals(root, STORE, { CODEX_HOME: join(base, 'none') })).toBeNull();
  });
});
