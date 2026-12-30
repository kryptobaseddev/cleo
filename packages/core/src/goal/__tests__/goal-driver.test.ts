/**
 * Whether a host drives a goal, told from what its hook file and its recorded
 * turns prove (T16503). Every file here is in a temp directory.
 *
 * @task T16503
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  codexCopyWarning,
  GOAL_QUIET_MS,
  type GoalTurns,
  goalDriver,
  goalStalledSince,
  goalStopHooks,
  inspectStopHook,
  knownGoalTurns,
  NO_TURNS,
  recordedHookFile,
} from '../driver.js';

const NOW = 1_798_000_000_000;
const RECENT = NOW - 60_000;
const LONG_AGO = NOW - GOAL_QUIET_MS - 1;
const OTHER = { hooks: [{ type: 'command', command: 'other-tool stop' }] };
const CLEO = { hooks: [{ type: 'command', command: 'cleo hook stop --provider codex' }] };

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-goal-driver-'));
  file = join(dir, 'profile', 'hooks.json');
  mkdirSync(dirname(file));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const hooks = (...Stop: object[]) => writeFileSync(file, JSON.stringify({ hooks: { Stop } }));
const trust = (...positions: string[]) =>
  writeFileSync(
    join(dirname(file), 'config.toml'),
    positions
      .map((at) => `[hooks.state.${JSON.stringify(`${file}:stop:${at}`)}]\ntrusted_hash = "x"\n`)
      .join('\n'),
  );

const run = (status: 'running' | 'waiting' | 'paused', seen: boolean, harness = 'codex') => ({
  goal: 'ship-a',
  status,
  bound: { harness, stops: seen ? 3 : 0, seen },
});
const turns = (over: Partial<GoalTurns>): GoalTurns => ({
  ...NO_TURNS,
  boundAt: LONG_AGO,
  sessionId: 'thread-1',
  ...over,
});

describe('inspectStopHook', () => {
  it('tells a missing, an untrusted and an installed hook apart', () => {
    expect(inspectStopHook(file, 'codex')).toBe('not-configured');
    hooks(OTHER);
    expect(inspectStopHook(file, 'codex')).toBe('not-configured');
    hooks(OTHER, CLEO);
    // No config.toml: CLEO cannot tell, so it does not claim a missing trust.
    expect(inspectStopHook(file, 'codex')).toBe('installed');
    trust('0:0');
    expect(inspectStopHook(file, 'codex')).toBe('untrusted');
    trust('0:0', '1:0');
    expect(inspectStopHook(file, 'codex')).toBe('installed');
  });

  it('asks only Codex for trust, and calls an unreadable file unknown', () => {
    hooks(CLEO);
    trust();
    expect(inspectStopHook(file, 'claude')).toBe('installed');
    expect(inspectStopHook(dirname(file), 'claude')).toBe('unknown');
  });
});

describe('goalDriver', () => {
  it('says yes only after a recent turn', () => {
    hooks(CLEO);
    expect(goalDriver(run('running', true), turns({ lastTurnAt: RECENT }), file, NOW)).toEqual({
      driven: 'yes',
      lastTurnAt: RECENT,
      quietSince: RECENT,
      hook: 'delivered',
      line: `A host is driving goal ship-a. Its last turn ended ${new Date(RECENT).toISOString()}.`,
    });
  });

  it('a goal whose host has gone is quiet, with the command that reopens its session', () => {
    hooks(CLEO);
    const gone = turns({ lastTurnAt: LONG_AGO });
    expect(goalDriver(run('running', true), gone, file, NOW)).toMatchObject({
      driven: 'unknown',
      hook: 'delivered',
      line: expect.stringMatching(/ship-a is quiet: its host is gone or still in one long turn/),
      fix: expect.stringContaining('codex resume thread-1'),
    });
    expect(goalDriver(run('running', true, 'claude'), gone, file, NOW).fix).toContain(
      'claude --resume thread-1',
    );
    // An id that is not plain text never reaches a shell command.
    const odd = { ...gone, sessionId: 'a; rm b' };
    expect(goalDriver(run('running', true), odd, file, NOW).fix).not.toContain('rm b');
  });

  it('a hook that is gone beats every earlier turn', () => {
    hooks(OTHER);
    expect(
      goalDriver(run('running', true), turns({ lastTurnAt: RECENT }), file, NOW),
    ).toMatchObject({
      driven: 'no',
      hook: 'not-configured',
      line: expect.stringContaining(`${file} has no CLEO Stop hook`),
      fix: expect.stringContaining('cleo goal install --harness codex'),
    });
  });

  it('a bound goal without any Stop says so and names the next step', () => {
    hooks(CLEO);
    trust();
    expect(goalDriver(run('running', false), turns({}), file, NOW)).toMatchObject({
      driven: 'no',
      lastTurnAt: null,
      quietSince: LONG_AGO,
      hook: 'untrusted',
      line: expect.stringMatching(/no trust record.*No Stop from codex has arrived since/),
      fix: expect.stringContaining('/hooks in Codex'),
    });
    const fresh = goalDriver(run('running', false), turns({ boundAt: RECENT }), null, NOW);
    expect(fresh).toMatchObject({ driven: 'unknown', hook: 'unknown' });
    expect(fresh.line).toMatch(/No host is proven.*No Stop from codex/);
  });

  it('Stops that arrived at an unknown time are neither missing nor a long quiet time', () => {
    hooks(CLEO);
    // The runtime counted Stops, but its turns could not be read in time.
    const driver = goalDriver(run('running', true), turns({}), file, NOW);
    expect(driver).toMatchObject({
      driven: 'unknown',
      lastTurnAt: null,
      quietSince: null,
      hook: 'delivered',
      line: expect.stringContaining('Stops from codex have arrived'),
    });
    expect(driver.line).not.toMatch(/No Stop|quiet/);
    expect(driver).not.toHaveProperty('fix');
    expect(goalStalledSince('running', knownGoalTurns(turns({}), true), NOW)).toBeNull();
    expect(goalStalledSince('running', knownGoalTurns(turns({}), false), NOW)).toBe(LONG_AGO);
  });

  it('shows a waiting goal as waiting, not as stalled', () => {
    hooks(CLEO);
    const held = turns({ lastTurnAt: LONG_AGO, waitUntil: NOW + 1_000 });
    const driver = goalDriver(run('waiting', true), held, file, NOW);
    expect(driver).toMatchObject({ driven: 'held', hook: 'delivered' });
    expect(driver.line).toContain(`is waiting until ${new Date(NOW + 1_000).toISOString()}`);
    expect(driver).not.toHaveProperty('fix');
    // Held on purpose stays held; a missing hook is still named with its repair.
    hooks(OTHER);
    expect(goalDriver(run('paused', true), held, file, NOW)).toMatchObject({
      driven: 'held',
      hook: 'not-configured',
      fix: expect.stringContaining('cleo goal install'),
    });
    expect(goalStalledSince('waiting', held, NOW)).toBeNull();
    expect(goalStalledSince('running', held, NOW)).toBe(LONG_AGO);
    // A later binding starts the count again.
    expect(goalStalledSince('running', { ...held, boundAt: RECENT }, NOW)).toBeNull();
  });
});

describe('the hook file of a start', () => {
  it('is read from the journal line of that run and that session only', () => {
    const at = { harness: 'codex', sessionId: 's1' };
    const by = { harness: 'codex', harnessSessionId: 's1' };
    mkdirSync(join(dir, '.cleo', 'audit'), { recursive: true });
    expect(recordedHookFile(dir, 'r1', at)).toBeNull();
    writeFileSync(
      join(dir, '.cleo', 'audit', 'goal-start.jsonl'),
      [{ runId: 'r1', hookFile: file }, { runId: 'r2' }, { runId: 'r3', hookFile: 'x' }]
        .map((line) => `${JSON.stringify({ ...by, ...line })}\n`)
        .join(''),
    );
    expect(recordedHookFile(dir, 'r1', at)).toBe(file);
    expect(recordedHookFile(dir, 'r2', at)).toBeNull();
    expect(recordedHookFile(dir, null, at)).toBeNull();
    // Bound to another session or harness since, or to one CLEO cannot read.
    expect(recordedHookFile(dir, 'r1', { ...at, sessionId: 's2' })).toBeNull();
    expect(recordedHookFile(dir, 'r1', { ...at, harness: 'claude' })).toBeNull();
    expect(recordedHookFile(dir, 'r1', { ...at, sessionId: null })).toBeNull();
  });
});

describe('codexCopyWarning', () => {
  it('warns about a Codex home of its own until ~/.codex holds the entry', () => {
    hooks(CLEO);
    const env = { HOME: dir };
    expect(codexCopyWarning(file, env)).toMatch(/rebuilds it.*CODEX_HOME="\$HOME\/\.codex"/);
    const source = join(dir, '.codex', 'hooks.json');
    expect(codexCopyWarning(source, env)).toBeNull();
    mkdirSync(dirname(source));
    writeFileSync(source, JSON.stringify({ hooks: { Stop: [CLEO] } }));
    expect(codexCopyWarning(file, env)).toBeNull();
  });
});

describe('goalStopHooks', () => {
  it('lists each harness, with a delivery only for the one the goal runs in', () => {
    hooks(CLEO);
    const env = { HOME: dir, CODEX_HOME: dirname(file) };
    expect(goalStopHooks(dir, null, env)).toMatchObject([
      { harness: 'claude', state: 'not-configured', lastTurnAt: null },
      { harness: 'codex', file, state: 'installed', lastTurnAt: null },
    ]);
    const driver = goalDriver(run('running', true), turns({ lastTurnAt: RECENT }), file, NOW);
    expect(goalStopHooks(dir, { harness: 'codex', driver }, env)).toMatchObject([
      { harness: 'claude', state: 'not-configured', lastTurnAt: null },
      { harness: 'codex', state: 'delivered', lastTurnAt: RECENT },
    ]);
  });
});
