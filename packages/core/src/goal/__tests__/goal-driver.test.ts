/**
 * Whether a host drives a goal, told from what its hook file and its recorded
 * turns prove (T16503). Every file here is in a temp directory.
 *
 * @task T16503
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GoalHookState } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boundHookFile,
  CODEX_TRUST_STEP,
  codexCopyWarning,
  GOAL_QUIET_MS,
  type GoalTurns,
  goalDriver,
  goalHarnessHook,
  goalStalledSince,
  goalStopHooks,
  hasTrustRecord,
  inspectStopHook,
  knownGoalTurns,
  missingGoalHook,
  NO_TURNS,
  unprovenContinuation,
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

/** A reader outside every harness session. */
const NO_ENV = () => ({ HOME: dir });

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

  it('never offers to resume a session that is at work, and says what is missing (T16686)', () => {
    hooks(CLEO);
    trust('0:0');
    // Bound long ago, no Stop since, and the thread still runs CLEO commands.
    const working = goalDriver(run('running', false), turns({}), file, NOW, RECENT);
    expect(working).toMatchObject({
      driven: 'unknown',
      hook: 'installed',
      line: expect.stringMatching(/session of goal ship-a is at work.*no end of a turn reaches/),
      fix: expect.stringContaining('"cleo hook stop" under /hooks'),
    });
    expect(working.fix).not.toContain('codex resume');
    // Last seen long ago, or not known: as before.
    for (const seenAt of [LONG_AGO, null])
      expect(goalDriver(run('running', false), turns({}), file, NOW, seenAt).fix).toContain(
        'codex resume thread-1',
      );
    // A missing trust is still the first thing to repair.
    trust();
    expect(goalDriver(run('running', false), turns({}), file, NOW, RECENT)).toMatchObject({
      driven: 'no',
      hook: 'untrusted',
      fix: CODEX_TRUST_STEP,
    });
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

/** One Stop entry of CLEO, as each harness keeps it, and where. */
const HARNESSES = [
  ['claude', '.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [CLEO] } })],
  ['codex', 'codex-home/hooks.json', JSON.stringify({ hooks: { Stop: [CLEO] } })],
  ['kimi', 'kimi-home/config.toml', '[[hooks]]\ncommand = "cleo hook stop --provider kimi"\n'],
  ['antigravity', '.agents/hooks.json', JSON.stringify({ cleo: { Stop: [CLEO] } })],
] as const;

describe('unprovenContinuation (T16686)', () => {
  const said = (hook: GoalHookState, recorded: boolean, status: 'running' | 'paused' = 'running') =>
    unprovenContinuation(run(status, false), hook, recorded);

  it('asks for trust only where no record of it is seen', () => {
    expect(said('installed', true)).toMatch(/has a trust record.*normal until the first turn ends/);
    expect(said('installed', true)).not.toContain(CODEX_TRUST_STEP);
    expect(said('untrusted', false)).toContain(CODEX_TRUST_STEP);
    // A file without a config beside it says nothing about trust.
    for (const hook of ['installed', 'unknown'] as const)
      expect(said(hook, false)).toMatch(/cannot see from here.*If a turn has ended/);
    expect(said('not-configured', false)).toContain('cleo goal install --harness codex');
  });

  it('says nothing of a held goal, nor once a Stop has come', () => {
    expect(said('untrusted', false, 'paused')).toBeUndefined();
    expect(unprovenContinuation(run('running', true), 'delivered', true)).toBeUndefined();
  });

  it('sees a record only in the config beside the hook file', () => {
    hooks(CLEO);
    expect(hasTrustRecord(file)).toBe(false);
    trust();
    expect(hasTrustRecord(file)).toBe(false);
    trust('0:0');
    expect(hasTrustRecord(file)).toBe(true);
  });
});

describe('goalHarnessHook (T16655)', () => {
  const homes = () => ({
    HOME: dir,
    CODEX_HOME: join(dir, 'codex-home'),
    KIMI_CODE_HOME: join(dir, 'kimi-home'),
  });

  it.each(
    HARNESSES,
  )('says for %s whether its Stop hook is there, and the one step when not', (harness, path, body) => {
    const at = join(dir, path);
    const missing = goalHarnessHook(dir, harness, homes());
    expect(missing).toMatchObject({ driven: 'no', harness, hook: 'not-configured', file: at });
    expect(missing.line).toMatch(/^NOT DRIVEN: .* has no CLEO Stop hook .*stops after each turn/);
    expect(missing.fix).toContain(`cleo goal install --harness ${harness}`);
    // Looking writes nothing.
    expect(existsSync(dirname(at))).toBe(false);

    mkdirSync(dirname(at));
    writeFileSync(at, body);
    const there = goalHarnessHook(dir, harness, homes());
    // No finished turn yet, so it claims no more than the hook.
    expect(there).toMatchObject({ driven: 'unknown', hook: 'installed', file: at });
    expect(there.line).toMatch(/has the CLEO Stop hook/);
    expect(there).not.toHaveProperty('fix');
  });

  it('names a Codex hook nobody trusts, with the step in Codex', () => {
    hooks(CLEO);
    trust();
    expect(goalHarnessHook(dir, 'codex', { HOME: dir, CODEX_HOME: dirname(file) })).toMatchObject({
      driven: 'no',
      hook: 'untrusted',
      line: expect.stringMatching(/^NOT DRIVEN: Codex does not trust/),
      fix: expect.stringContaining('/hooks in Codex'),
    });
  });

  it('takes a commented Kimi line for no hook, and a hook in the settings of the user for one', () => {
    mkdirSync(join(dir, 'kimi-home'));
    writeFileSync(join(dir, 'kimi-home', 'config.toml'), '# command = "cleo hook stop"\n');
    expect(goalHarnessHook(dir, 'kimi', homes()).hook).toBe('not-configured');
    const user = join(dir, 'claude-home', 'settings.json');
    mkdirSync(dirname(user));
    writeFileSync(user, JSON.stringify({ hooks: { Stop: [CLEO] } }));
    const env = { ...homes(), CLAUDE_CONFIG_DIR: dirname(user) };
    expect(goalHarnessHook(dir, 'claude', env)).toMatchObject({ hook: 'installed', file: user });
  });

  it('claims nothing about a harness whose hook it does not know', () => {
    expect(goalHarnessHook(dir, 'hermes', homes())).toMatchObject({
      driven: 'unknown',
      hook: 'unknown',
      file: null,
    });
  });
});

describe('missingGoalHook (T16655)', () => {
  const held = { runId: 'r1', status: 'running', harness: 'codex', sessionId: 's1' };
  const env = () => ({ HOME: dir, CODEX_HOME: dirname(file), CODEX_THREAD_ID: 's1' });

  it('takes a Stop that arrived for trust, until the goal is quiet', () => {
    hooks(CLEO);
    trust();
    const now = Date.now();
    const came = turns({ boundAt: now - 5_000, lastTurnAt: now - 1_000 });
    expect(missingGoalHook(dir, held, NO_TURNS, env())).toMatch(
      /^not driven: Codex does not trust/,
    );
    expect(missingGoalHook(dir, held, came, env())).toBeUndefined();
    // Only a turn of this session counts.
    expect(missingGoalHook(dir, held, { ...came, boundAt: now }, env())).toBeDefined();
    const quiet = now - GOAL_QUIET_MS - 1_000;
    const gone = turns({ boundAt: quiet - 1_000, lastTurnAt: quiet });
    expect(missingGoalHook(dir, held, gone, env())).toBeDefined();
  });

  it('says nothing of a held run, nor of a session whose home it cannot know', () => {
    hooks(OTHER);
    expect(missingGoalHook(dir, held, NO_TURNS, env())).toBe(
      'not driven: Codex has no CLEO Stop hook',
    );
    expect(missingGoalHook(dir, { ...held, status: 'paused' }, NO_TURNS, env())).toBeUndefined();
    const other = { ...env(), CODEX_THREAD_ID: 's2' };
    expect(missingGoalHook(dir, held, NO_TURNS, other)).toBeUndefined();
  });
});

describe('a Claude Code hook that is not where CLEO looks (T16655)', () => {
  const held = { runId: 'r1', status: 'running', harness: 'claude', sessionId: 's1' };
  const own = () => ({ HOME: dir, CLAUDE_CODE_SESSION_ID: 's1' });
  const local = () => join(dir, '.claude', 'settings.local.json');
  const minutesAgo = (minutes: number): GoalTurns => {
    const at = Date.now() - minutes * 60_000;
    return turns({ boundAt: at - 60_000, lastTurnAt: at });
  };

  it('is unknown to a reader with other settings of the user, and there for its own session', () => {
    const user = join(dir, 'claude-home');
    mkdirSync(user);
    writeFileSync(join(user, 'settings.json'), JSON.stringify({ hooks: { Stop: [CLEO] } }));
    const at = { harness: 'claude', sessionId: 's1' };
    const reader = {
      HOME: dir,
      CLAUDE_CONFIG_DIR: join(dir, 'other'),
      CLAUDE_CODE_SESSION_ID: 's2',
    };
    expect(boundHookFile(dir, 'r1', at, reader)).toBeNull();
    expect(missingGoalHook(dir, held, NO_TURNS, reader)).toBeUndefined();
    const session = { ...own(), CLAUDE_CONFIG_DIR: user };
    expect(boundHookFile(dir, 'r1', at, session)).toBe(join(user, 'settings.json'));
    expect(missingGoalHook(dir, held, NO_TURNS, session)).toBeUndefined();
    // One in the project is there for every reader.
    mkdirSync(dirname(local()));
    writeFileSync(local(), JSON.stringify({ hooks: { Stop: [CLEO] } }));
    expect(boundHookFile(dir, 'r1', at, reader)).toBe(local());
  });

  it('counts as there while turns end, and as missing after 30 quiet minutes', () => {
    const missing = 'not driven: Claude Code has no CLEO Stop hook';
    // Bound, read, and no turn yet.
    const bound = turns({ boundAt: Date.now() - 60_000 });
    expect(missingGoalHook(dir, held, bound, own())).toBe(missing);
    expect(goalDriver(run('running', false, 'claude'), bound, local()).driven).toBe('no');
    // Turns that were not read, or a Stop at an unknown time, prove nothing.
    expect(missingGoalHook(dir, held, NO_TURNS, own())).toBeUndefined();
    expect(goalDriver(run('running', true, 'claude'), bound, local())).toMatchObject({
      driven: 'unknown',
      hook: 'delivered',
    });
    expect(missingGoalHook(dir, held, minutesAgo(1), own())).toBeUndefined();
    expect(missingGoalHook(dir, held, minutesAgo(31), own())).toBe(missing);
    const driver = (minutes: number) =>
      goalDriver(run('running', true, 'claude'), minutesAgo(minutes), local());
    expect(driver(1)).toMatchObject({ driven: 'yes', hook: 'delivered' });
    expect(driver(1)).not.toHaveProperty('fix');
    expect(driver(31)).toMatchObject({ driven: 'no', hook: 'not-configured' });
    // A turn before this session took the goal over says nothing about it.
    const before = { ...minutesAgo(1), boundAt: Date.now() };
    expect(missingGoalHook(dir, held, before, own())).toBe(missing);
    expect(goalDriver(run('running', true, 'claude'), before, local()).driven).toBe('no');
  });

  it('stays missing for the others, whatever turn came', () => {
    const env = { HOME: dir, CODEX_HOME: dir, CODEX_THREAD_ID: 's1' };
    for (const harness of ['codex', 'antigravity'])
      expect(missingGoalHook(dir, { ...held, harness }, minutesAgo(1), env)).toMatch(
        /has no CLEO Stop hook$/,
      );
  });
});

describe('the hook file of a session', () => {
  it('is read from the journal line of that run and that session only', () => {
    const at = { harness: 'codex', sessionId: 's1' };
    const by = { harness: 'codex', harnessSessionId: 's1' };
    mkdirSync(join(dir, '.cleo', 'audit'), { recursive: true });
    expect(boundHookFile(dir, 'r1', at, NO_ENV())).toBeNull();
    writeFileSync(
      join(dir, '.cleo', 'audit', 'goal-start.jsonl'),
      [{ runId: 'r1', hookFile: file }, { runId: 'r2' }, { runId: 'r3', hookFile: 'x' }]
        .map((line) => `${JSON.stringify({ ...by, ...line })}\n`)
        .join(''),
    );
    expect(boundHookFile(dir, 'r1', at, NO_ENV())).toBe(file);
    expect(boundHookFile(dir, 'r2', at, NO_ENV())).toBeNull();
    expect(boundHookFile(dir, null, at, NO_ENV())).toBeNull();
    // Bound to another session or harness since, or to one CLEO cannot read.
    expect(boundHookFile(dir, 'r1', { ...at, sessionId: 's2' }, NO_ENV())).toBeNull();
    expect(boundHookFile(dir, 'r1', { ...at, harness: 'claude' }, NO_ENV())).toBeNull();
    expect(boundHookFile(dir, 'r1', { ...at, sessionId: null }, NO_ENV())).toBeNull();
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
      { harness: 'kimi', state: 'not-configured', lastTurnAt: null },
      { harness: 'antigravity', state: 'not-configured', lastTurnAt: null },
    ]);
    const driver = goalDriver(run('running', true), turns({ lastTurnAt: RECENT }), file, NOW);
    expect(goalStopHooks(dir, { harness: 'codex', driver }, env)).toMatchObject([
      { harness: 'claude', state: 'not-configured', lastTurnAt: null },
      { harness: 'codex', state: 'delivered', lastTurnAt: RECENT },
      { harness: 'kimi', state: 'not-configured', lastTurnAt: null },
      { harness: 'antigravity', state: 'not-configured', lastTurnAt: null },
    ]);
  });
});
