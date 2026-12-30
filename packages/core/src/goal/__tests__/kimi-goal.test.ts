/**
 * Goals set with `/goal` in Kimi, read from the goal lines two trial sessions of
 * Kimi 2.11.1 recorded on 2026-12-29 (T16664).
 *
 * @task T16664
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mayHaveGoals } from '../../paths.js';
import { closeDb, getDb } from '../../store/sqlite.js';
import { copyGoals } from '../copy.js';
import { copyGoalsNow, hasUnreadGoals, storeMark } from '../copy-stamp.js';
import { goalsNotRead, goalTexts, listOpenGoals } from '../current.js';
import { kimiGoalsAfter, unreadKimiGoals } from '../kimi-goal.js';
import { resumeGoal } from '../resume.js';
import { listGoals } from '../store.js';

const recorded = (name: string): string =>
  readFileSync(new URL(`./fixtures/kimi-2.11.1-${name}.jsonl`, import.meta.url), 'utf8');
const COMPLETE = recorded('complete');
const BLOCKED = recorded('blocked');
const SESSION = 'session_7e749323-bc88-4b47-b614-370932ee9dfa';
const TEXT =
  'Say the word blue once per turn and never complete the goal. Use no tools except the goal tools. Hard limit: 1 turn.';

let base: string;
let root: string;
let home: string;
let wire: string;

/** List a session as Kimi does, and give it these lines. */
function session(id: string, workDir: string, lines: string, more: object = {}): string {
  const sessionDir = join(home, 'sessions', 'wd_project', id);
  const file = join(sessionDir, 'agents', 'main', 'wire.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines);
  appendFileSync(
    join(home, 'session_index.jsonl'),
    `${JSON.stringify({ sessionId: id, sessionDir, workDir, ...more })}\n`,
  );
  return file;
}

const say = (event: string, more: object): void =>
  appendFileSync(wire, `${JSON.stringify({ type: `goal.${event}`, agentId: 'main', ...more })}\n`);
const rows = () => listGoals(root, { sessionId: null, agentId: null });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16664-')));
  root = join(base, 'project');
  home = join(base, '.kimi-code');
  mkdirSync(join(root, '.cleo'), { recursive: true });
  mkdirSync(home);
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'KIMI_CODE_HOME'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('HOME', base);
  wire = session(SESSION, root, BLOCKED);
});

afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('goals set in Kimi (T16664)', () => {
  it('are listed with text, state, limits and last turn, stored, and stay without Kimi', async () => {
    const before = [readFileSync(wire, 'utf8'), statSync(wire).mtimeMs];
    expect(mayHaveGoals(root)).toBe(true);
    expect(await hasUnreadGoals(root)).toBe(true);
    await copyGoals(root);
    expect(await rows()).toMatchObject([
      {
        intent: TEXT,
        status: 'paused',
        goalKind: { kind: 'harness', harness: 'kimi', harnessSessionId: SESSION },
      },
    ]);
    expect(await hasUnreadGoals(root)).toBe(false);
    expect(await copyGoals(root)).toEqual([]);
    expect([readFileSync(wire, 'utf8'), statSync(wire).mtimeMs]).toEqual(before);

    rmSync(home, { recursive: true });
    const [goal] = await listOpenGoals(root);
    expect(goal).toMatchObject({
      goal: 'kimi:7e749323',
      title: TEXT,
      status: 'blocked',
      harness: 'kimi',
      updatedAt: 1798578065762,
      usage: { tokenBudget: null, tokensUsed: 250, secondsUsed: 5, turnBudget: 1 },
      continue: `kimi --session ${SESSION}`,
    });
    expect(goal?.state).toMatch(
      /^blocked in Kimi: Blocked after goal budget reached: turn budget 1, no judged turn since /,
    );
  });

  it('have names that differ, although every id of Kimi begins alike', async () => {
    const other = (text: string): string => BLOCKED.replaceAll('Say the word blue', text);
    session('session_aaaaaaaa-1', root, other('Say red'));
    session('session_aaaaaaaa-2', root, other('Say green'));
    await copyGoals(root);
    const names = (await listOpenGoals(root)).map(({ goal }) => goal);
    expect(names.sort()).toEqual(['kimi:7e749323', 'kimi:aaaaaaaa-1', 'kimi:aaaaaaaa-2']);
    for (const name of ['kimi:7e749323', `kimi:${SESSION}`])
      expect(await goalTexts(root, name)).toMatchObject([{ goal: 'kimi:7e749323', text: TEXT }]);
  });

  it('go on only in Kimi for now: resume names the command and writes nothing', async () => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(wire, old, old);
    await copyGoals(root);
    const before = await rows();
    expect(await resumeGoal(root, { slug: 'kimi:7e749323' })).toMatchObject({
      success: false,
      error: { code: 'E_GOAL_NOT_MOVABLE', fix: `kimi --session ${SESSION}` },
    });
    expect(await rows()).toEqual(before);
    expect(await listOpenGoals(root)).toMatchObject([{ continue: `kimi --session ${SESSION}` }]);
  });

  it('name no command while their session works, also before they are stored', async () => {
    await getDb(root);
    expect(await resumeGoal(root)).toMatchObject({
      error: { code: 'E_GOAL_NOT_MOVABLE', fix: expect.stringMatching(/^Its session was active/) },
    });
    const [goal] = await listOpenGoals(root);
    expect(goal?.state).toContain('its session was active in the last 30 minutes; not stored');
    expect(goal).not.toHaveProperty('continue');
  });

  it('are over when Kimi completed and then cleared them', async () => {
    writeFileSync(wire, COMPLETE);
    await copyGoals(root);
    expect(await rows()).toMatchObject([
      { status: 'satisfied', run: { status: 'complete', turn: 2, usage: { turnBudget: 3 } } },
    ]);
    expect(await listOpenGoals(root)).toEqual([]);
  });

  it('go on from the stored state, although later lines do not have the text', async () => {
    await copyGoals(root);
    say('update', { status: 'active', actor: 'user', time: 1798578070000 });
    say('update', { turnsUsed: 2, time: 1798578071000 });
    expect(await listOpenGoals(root)).toMatchObject([{ title: TEXT, status: 'running' }]);
    await copyGoals(root);
    expect(await rows()).toMatchObject([{ status: 'active', run: { turn: 2, next: null } }]);
  });

  it('stay open when cleared, and are history when another text replaced them', async () => {
    say('clear', { time: 1798578080000 });
    await copyGoals(root);
    expect(await listOpenGoals(root)).toMatchObject([
      {
        status: 'aborted',
        state: expect.stringMatching(/^cleared in Kimi at .*not known by whom/),
      },
    ]);
    say('create', { objective: 'Say red.', time: 1798578090000 });
    say('clear', { time: 1798578091000 });
    say('create', {
      objective: 'Say green.',
      completionCriterion: 'Green was said.',
      time: 1798578091001,
    });
    await copyGoals(root);
    const states = Object.fromEntries((await rows()).map((row) => [row.intent, row.run?.status]));
    expect(states).toEqual({
      [TEXT]: 'aborted',
      'Say red.': 'superseded',
      'Say green.\n\nComplete when: Green was said.': 'running',
    });
  });

  it('give the same result when the same lines are read twice', () => {
    const [found] = unreadKimiGoals(root, 'store').sessions;
    if (!found) throw new Error('no session');
    const once = kimiGoalsAfter(SESSION, found.records);
    expect(kimiGoalsAfter(SESSION, found.records, once)).toEqual(once);
  });

  it('belong to the project of the session, also from a removed worktree', () => {
    const other = join(base, 'other');
    mkdirSync(join(other, '.cleo'), { recursive: true });
    session('session_1', other, BLOCKED);
    session('session_2', join(base, 'gone'), BLOCKED, { projectRoot: root });
    session('session_3', root, BLOCKED);
    appendFileSync(
      join(home, 'session_index.jsonl'),
      '{"sessionId":"session_3","deleted":true}\n{"half',
    );
    const ids = unreadKimiGoals(root, 'store').sessions.map(({ sessionId }) => sessionId);
    expect(ids.sort()).toEqual([SESSION, 'session_2'].sort());
  });

  it('are read in the homes the environment and the project name, not in old sessions', () => {
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(wire, old, old);
    expect(unreadKimiGoals(root, 'store').sessions).toEqual([]);
    for (const elsewhere of [join(base, 'account'), join(root, '.cleo-kimi')]) {
      home = elsewhere;
      mkdirSync(home);
      session(`session_${home.length}`, root, BLOCKED);
    }
    const env = { HOME: base, KIMI_CODE_HOME: join(base, 'account') };
    expect(unreadKimiGoals(root, 'store', false, env).sessions).toHaveLength(2);
  });

  it('do not take a quoted goal line of a message for a goal', () => {
    const quoted = JSON.stringify({ type: 'message', text: BLOCKED.split('\n')[0] });
    writeFileSync(wire, `${quoted}\n`);
    expect(unreadKimiGoals(root, storeMark(root))).toEqual({ sessions: [], problem: null });
  });

  it('say what could not be read, beside the goals that were', async () => {
    await copyGoals(root);
    const second = session('session_4', root, BLOCKED);
    rmSync(second);
    mkdirSync(second);
    const said = expect.stringMatching(/^Kimi goals could not be read: ./);
    expect(await goalsNotRead(root)).toEqual([said]);
    expect(await listOpenGoals(root)).toMatchObject([{ goal: 'kimi:7e749323' }]);
    expect(await copyGoalsNow(root)).toEqual(said);
    expect(await hasUnreadGoals(root)).toBe(false);
  });

  it('leave a very long session to the copy, and say so', () => {
    const { sessions, problem } = unreadKimiGoals(root, 'store', false, { HOME: base }, 10);
    expect(sessions).toMatchObject([{ sessionId: SESSION, records: [] }]);
    expect(problem).toContain('the next copy reads them');
    const whole = unreadKimiGoals(root, 'store', true, { HOME: base }, 10);
    expect(whole.problem).toBeNull();
    expect(whole.sessions[0]?.records).toHaveLength(5);
  });
});
