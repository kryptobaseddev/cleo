/**
 * Goals in a real linked git worktree, through the built CLI, the Stop hook and the
 * published goal runtime (T16656). Nothing here names a path to CLEO: every command is
 * started in the folder a person or an agent stands in.
 *
 * @task T16656
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { goalCopyLock } from '@cleocode/core/goal/copy-stamp.js';
import { buildGoalDraft, renderGoalYaml } from '@cleocode/core/goal/draft.js';
import { acquireLock } from '@cleocode/core/store/lock.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../../bin/cleo.js', import.meta.url));
const BUILT = existsSync(fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url)));
const RUNTIME = join(
  dirname(
    createRequire(new URL('../../../../core/package.json', import.meta.url)).resolve(
      '@cleocode/goal/status',
    ),
  ),
  'cli.js',
);
const HOLDER = 'aaaaaaaa-1111-4111-8111-111111111111';
const NEXT = 'bbbbbbbb-2222-4222-8222-222222222222';

const RUNS_HERE = BUILT && process.platform !== 'win32';

let dir: string;
let main: string;

/** A session of Claude Code by its id, or of another harness by the variable it sets. */
type Session = string | null | Readonly<Record<string, string>>;

/** A command in `cwd`, with every path of CLEO inside the temp folder. */
function optionsFor(cwd: string, session: Session) {
  return {
    cwd,
    encoding: 'utf8' as const,
    timeout: 60_000,
    env: {
      PATH: `${join(dir, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: join(dir, 'home'),
      CLEO_HOME: join(dir, 'cleo-home'),
      XDG_DATA_HOME: join(dir, 'data'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      CLEO_STEWARD_UNIT_DISABLE: '1',
      CLEO_AGENTMBX_DISABLE: '1',
      ...(typeof session === 'string' ? { CLAUDE_CODE_SESSION_ID: session } : session),
    },
  };
}

/** Run something there and wait for it. */
const run = (cwd: string, session: Session, command: string, args: string[], input = '') =>
  spawnSync(command, args, { ...optionsFor(cwd, session), input });

/** The answer of a cleo command. */
function cleo(cwd: string, session: Session, ...args: string[]) {
  const { stdout, stderr } = run(cwd, session, 'cleo', args);
  const line = stdout.trim().split('\n').at(-1) ?? '';
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`cleo ${args.join(' ')}: ${stdout}${stderr}`);
  }
}

const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd: main, stdio: 'pipe' },
  );

const goalIn = (checkout: string) => join(checkout, '.cleo', 'goals', 'ship-a');
const runOf = (checkout: string) =>
  JSON.parse(readFileSync(join(goalIn(checkout), 'run.json'), 'utf8'));

/** The end of a turn, as the harness reports it in the folder it works in. */
const stop = (checkout: string) =>
  run(
    checkout,
    HOLDER,
    'cleo',
    ['hook', 'stop', '--provider', 'claude-code'],
    JSON.stringify({
      session_id: HOLDER,
      transcript_path: '',
      cwd: checkout,
      stop_hook_active: false,
    }),
  );

/** Wait until the detached copy has stored the files as they are now. */
async function stored(checkout: string): Promise<void> {
  const file = join(goalIn(checkout), 'run.json');
  const stamps = join(checkout, '.cleo', 'cache', 'goal-copy.json');
  for (let i = 0; i < 100; i++) {
    const { size, mtimeMs } = statSync(file);
    if (existsSync(stamps) && readFileSync(stamps, 'utf8').includes(`${size}:${mtimeMs}|`)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the goal in ${checkout} was not stored`);
}

beforeEach(() => {
  if (!RUNS_HERE) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-t16656-')));
  main = join(dir, 'project');
  for (const path of ['project', 'home', 'bin']) mkdirSync(join(dir, path));
  for (const [name, script] of [
    ['cleo', CLI],
    ['cleo-goal', RUNTIME],
  ] as const) {
    const file = join(dir, 'bin', name);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    chmodSync(file, 0o755);
  }
  git('init', '-q', '-b', 'main');
  expect(cleo(main, null, 'init').success).toBe(true);
  git('add', '-f', '.cleo/project.json', '.cleo/project-id');
  git('commit', '-qm', 'project');
});
afterEach(
  () => RUNS_HERE && rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
);

it.runIf(RUNS_HERE)(
  'T16681 admits distinct task drafts but refuses another copy of the first',
  () => {
    const start = (id: string, title: string, slug: string, session: string) => {
      const task = { id, title, description: title, size: null, acceptance: [title] };
      const draft = buildGoalDraft([{ task, rows: [] }], [], { root: main, id: slug });
      const folder = join(main, '.cleo', 'goals', slug);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'goal.yaml'), renderGoalYaml(draft));
      return run(
        main,
        { CLAUDE_CODE_SESSION_ID: session, CLEO_HOOK_PROVIDER: 'claude-code' },
        'cleo-goal',
        ['start', slug, '--session', session, '--json'],
      );
    };
    const report = start('T005', 'Send the monthly report', 'report', HOLDER);
    expect(report.stdout, report.stderr).toContain('"ok":true');
    const search = start('T006', 'Fix search ranking', 'search', NEXT);
    expect(search.stdout, search.stderr).toContain('"ok":true');
    const copy = start(
      'T005',
      'Send the monthly report',
      'copy',
      'cccccccc-3333-4333-8333-333333333333',
    );
    expect(copy.stdout, copy.stderr).toContain('"code":"E_TRIAGE"');
    expect(existsSync(join(main, '.cleo', 'goals', 'copy', 'run.json'))).toBe(false);
  },
  60_000,
);

describe.runIf(RUNS_HERE)('a goal in a git worktree (T16656)', () => {
  /** A real worktree with a goal that the published runtime started in it. */
  function worktreeWithGoal(where: string): string {
    const tree = join(dir, where);
    mkdirSync(dirname(tree), { recursive: true });
    git('worktree', 'add', '-q', '-b', 'other', tree);
    mkdirSync(goalIn(tree), { recursive: true });
    writeFileSync(
      join(goalIn(tree), 'goal.yaml'),
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: Ship A',
        'intent: {verbatim: Ship A}',
        'outcome: done.txt exists',
        'non_goals: [anything else]',
        'criteria:',
        '  - {id: C1, statement: done.txt exists, check: {kind: file, path: done.txt}}',
        'verification: {mode: host}',
        '',
      ].join('\n'),
    );
    const args = ['start', 'ship-a', '--session', HOLDER, '--json'];
    const started = run(tree, HOLDER, 'cleo-goal', args);
    expect(started.stdout, started.stderr).toContain('"ok":true');
    return tree;
  }

  it('is ended in the worktree once the runtime has paused it', () => {
    const tree = worktreeWithGoal('elsewhere/tree');
    expect(cleo(tree, NEXT, 'goal', 'end', 'ship-a').error.code).toBe('E_GOAL_DRIVEN');
    // Turns that change nothing: the runtime pauses the goal by itself.
    for (let i = 0; i < 12 && runOf(tree).status !== 'paused'; i++) stop(tree);
    expect(runOf(tree).status).toBe('paused');
    expect(cleo(tree, NEXT, 'goal', 'end', 'ship-a').data).toMatchObject({ goal: 'ship-a' });
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'status', '--open').data.goals).toEqual([]);
  }, 180_000);

  it.each([
    'elsewhere/tree',
    'cleo-home/worktrees/p/T1',
  ])('is stored at each turn end, found from everywhere and got back when %s is removed', async (where) => {
    const tree = worktreeWithGoal(where);

    // The copy waits while another checkout is copied.
    const release = await acquireLock(goalCopyLock(main));
    expect(stop(tree).stdout).toContain('"decision":"block"');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await release();
    await stored(tree);
    const { revision, turn } = runOf(tree);
    expect(turn).toBe(1);

    const row = { goal: 'ship-a', folder: goalIn(tree), revision };
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'status', '--open').data.goals).toMatchObject([row]);
    for (const from of [main, tree])
      expect(cleo(from, null, 'resume', '--no-prs').data.summary.goal.line).toContain(
        '| ship-a | 0/1 |',
      );
    for (const from of [main, tree])
      expect(cleo(from, null, 'goal', 'store', 'ship-a').data.goals).toMatchObject([
        { slug: 'ship-a' },
      ]);
    // Bare status is about one checkout; from another one it never passes for "no goal".
    const inside = cleo(tree, null, 'goal', 'status').data;
    expect(inside).toMatchObject({ live: { goal: 'ship-a' }, goals: [{ slug: 'ship-a' }] });
    expect(inside.elsewhere).toBeUndefined();
    const outside = cleo(main, null, 'goal', 'status').data;
    expect(outside.live?.goal ?? null).toBeNull();
    expect(outside).toMatchObject({
      goals: [],
      elsewhere: { folders: [tree], read: 'cleo goal status --open' },
    });
    expect(cleo(main, NEXT, 'goal', 'resume', 'ship-a').error).toMatchObject({
      code: 'E_TAKEOVER_ELSEWHERE',
      fix: expect.stringContaining(`cd ${tree} && cleo goal resume ship-a`),
    });
    // Inside the worktree the goal is taken over where it is.
    expect(cleo(tree, NEXT, 'goal', 'resume', 'ship-a', '--from', HOLDER).data).toMatchObject({
      dir: goalIn(tree),
      restored: false,
    });
    await stored(tree);
    const last = runOf(tree);
    expect(last.bound.sessionID).toBe(NEXT);

    git('worktree', 'remove', '--force', tree);
    expect(existsSync(tree)).toBe(false);
    expect(cleo(main, null, 'goal', 'status', '--open').data.goals).toMatchObject([
      { goal: 'ship-a', status: 'files-missing', revision: last.revision },
    ]);
    expect(cleo(main, HOLDER, 'goal', 'resume', 'ship-a', '--from', NEXT).data).toMatchObject({
      dir: goalIn(main),
      restored: true,
    });
    expect(runOf(main)).toMatchObject({ runId: last.runId, turn: last.turn });
  }, 180_000);

  it.each([
    'before',
    'after',
  ])('T16775: a take-over killed %s its write leaves a whole run, and can be repeated', (moment) => {
    const tree = worktreeWithGoal('linked');
    const before = runOf(tree);
    // The published runtime dies by SIGKILL at the rename that puts the new run in place.
    const killer = join(dir, 'kill.cjs');
    writeFileSync(
      killer,
      `const fs = require('node:fs');
const { renameSync } = fs;
if (process.argv[2] === 'takeover') {
  fs.renameSync = (from, to) => {
    const run = String(to).endsWith('run.json');
    if (run && '${moment}' === 'before') process.kill(process.pid, 'SIGKILL');
    renameSync(from, to);
    if (run) process.kill(process.pid, 'SIGKILL');
  };
  require('node:module').syncBuiltinESMExports();
}
`,
    );
    const killed = { CLAUDE_CODE_SESSION_ID: NEXT, NODE_OPTIONS: `--require=${killer}` };
    const named = ['--from', HOLDER];
    expect(cleo(tree, killed, 'goal', 'resume', 'ship-a', ...named).error).toMatchObject({
      code: 'E_GOAL_TAKEOVER_FAILED',
      fix: expect.stringContaining('cleo goal status --open'),
    });
    const left = runOf(tree);
    if (moment === 'before') expect(left).toEqual(before);
    else expect(left).toMatchObject({ runId: before.runId, bound: { sessionID: NEXT } });

    if (moment === 'after')
      expect(cleo(tree, NEXT, 'goal', 'resume', 'ship-a', ...named).error).toMatchObject({
        code: 'E_TAKEOVER_HOLDER_CHANGED',
        fix: expect.stringContaining('repeat without --from: cleo goal resume ship-a'),
      });
    const again = moment === 'before' ? named : [];
    expect(cleo(tree, NEXT, 'goal', 'resume', 'ship-a', ...again).data).toMatchObject({
      dir: goalIn(tree),
    });
    const last = runOf(tree);
    expect(last).toMatchObject({ runId: before.runId, bound: { sessionID: NEXT } });
    expect(last.revision).toBe(before.revision + 1);
  }, 180_000);
});

describe.runIf(RUNS_HERE)('a goal set with /goal, in another harness (T16662)', () => {
  const TEXT = 'Make the shop fast: "really" fast,\n  not just faster. # Ünïcode';

  /** What Claude Code writes when a goal is set and judged once, so many hours ago. */
  function setInClaude(hours: number, session = HOLDER, condition = TEXT): void {
    const at = new Date(Date.now() - hours * 3_600_000);
    const folder = join(dir, 'home', '.claude', 'projects', main.replace(/[^a-zA-Z0-9]/g, '-'));
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${session}.jsonl`);
    const records = [{ sentinel: true }, { reason: 'The cart is still slow' }].map((more) => ({
      type: 'attachment',
      sessionId: session,
      timestamp: at.toISOString(),
      attachment: { type: 'goal_status', met: false, condition, ...more },
    }));
    appendFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    utimesSync(file, at, at);
  }

  /** What Codex keeps of a goal, from a recording of it. */
  function setInCodex(text = TEXT): string {
    const fixture = '../../../../core/src/goal/__tests__/fixtures/codex-0.180.0.sql';
    const parts = readFileSync(new URL(fixture, import.meta.url), 'utf8').split(
      '\n-- state_5.sqlite\n',
    );
    const home = join(dir, 'home', '.codex');
    mkdirSync(home);
    for (const [i, name] of ['goals_1.sqlite', 'state_5.sqlite'].entries()) {
      const db = new DatabaseSync(join(home, name));
      db.exec(parts[i] ?? '');
      if (i === 0) db.prepare("UPDATE thread_goals SET status = 'active', objective = ?").run(text);
      else db.prepare('UPDATE threads SET cwd = ?, rollout_path = ?').run(main, join(dir, 'none'));
      db.close();
    }
    return '01a2c39a-0155-7662-a9ab-be49b85bd6ac';
  }

  /** The one open goal, and its run. */
  function theGoal() {
    const { goals } = cleo(main, null, 'goal', 'status', '--open').data;
    expect(goals).toHaveLength(1);
    const { goal, folder } = goals[0];
    return { goal, folder, run: JSON.parse(readFileSync(join(folder, 'run.json'), 'utf8')) };
  }

  it.each([
    ['claude', 'codex', { CODEX_THREAD_ID: NEXT }],
    ['claude', 'kimi', { KIMI_CODE_SESSION_ID: NEXT }],
    ['claude', 'antigravity', { ANTIGRAVITY_CONVERSATION_ID: NEXT }],
    ['codex', 'claude', { CLAUDE_CODE_SESSION_ID: NEXT }],
  ] as const)(
    'goes on from %s in %s with the words of the owner',
    (from, to, session) => {
      const old = from === 'codex' ? setInCodex() : HOLDER;
      if (from === 'claude') setInClaude(3);
      const name = `${from}:${old.slice(0, 8)}`;
      const answer = cleo(main, session, 'goal', 'resume', name);
      expect(answer.success, JSON.stringify(answer.error)).toBe(true);
      expect(answer.data.handover.ownerText.trim()).toBe(TEXT);
      expect(answer.data.continuedFrom).toMatchObject({
        goal: name,
        harness: from,
        sessionId: old,
        status: 'running',
        progress: from === 'claude' ? 'The cart is still slow' : null,
        reopen: from === 'claude' ? `claude --resume ${old}` : `codex resume ${old}`,
        note: expect.stringContaining('/goal clear'),
      });
      // CLEO Goal drives it now, bound to this session, and it is the only one left.
      const { goal, folder, run } = theGoal();
      expect(goal).toMatch(new RegExp(`^${from}-${old.slice(0, 8)}-[0-9a-f]{6}$`));
      expect(run).toMatchObject({ status: 'running', bound: { harness: to, sessionID: NEXT } });
      expect(run.parentSessionID).toBeUndefined();
      const contract = readFileSync(join(folder, 'goal.yaml'), 'utf8');
      expect(contract).toContain('gave no criteria');
      expect(contract).toContain(old);
      // The old name leads to the new goal, whose holder is protected like any other.
      expect(cleo(main, { CODEX_THREAD_ID: 'other' }, 'goal', 'resume', name).error).toMatchObject({
        code: 'E_TAKEOVER_HOLDER_LIVE',
        message: expect.stringContaining(NEXT),
      });
    },
    120_000,
  );

  it('T16668 keeps the managed goal, its plan and all 254 checks when Codex has the same words', () => {
    const text = TEXT.padEnd(795, 'x');
    const session = cleo(
      main,
      HOLDER,
      'session',
      'start',
      '--scope',
      'global',
      '--name',
      'fixture',
      '--agent',
      'fixture',
    );
    expect(session.success, JSON.stringify(session.error)).toBe(true);
    const setup = { CLEO_SESSION_ID: session.data.id };
    const root = cleo(
      main,
      setup,
      'saga',
      'create',
      '--title',
      'Provider continuity',
      '--description',
      'Keep work across provider changes',
      '--acceptance',
      'Preserve the goal|Preserve the plan|Keep task links|Retain evidence|Keep the holder',
    );
    expect(root.success, JSON.stringify(root.error)).toBe(true);
    const added = cleo(
      main,
      setup,
      'add',
      '--type',
      'epic',
      '--parent',
      root.data.created[0],
      '--title',
      'Project recovery',
      '--description',
      'Restore project work across providers',
      '--acceptance',
      'Preserve all work|Preserve the plan|Preserve evidence|Keep the holder|Retain owner text',
    );
    expect(added.success, JSON.stringify(added.error)).toBe(true);
    const task = added.data.created[0];
    const plan = 'recover-project';
    const doc = cleo(
      main,
      setup,
      'docs',
      'add',
      task,
      '--type',
      'plan',
      '--slug',
      plan,
      '--content',
      '# Project recovery\n\n## Goal\nRestore work\n\n## Steps\n1. Read the existing goal\n\n## Owners\nProject lead\n',
    );
    expect(doc.success, JSON.stringify(doc.error)).toBe(true);
    const folder = goalIn(main);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'goal.yaml'),
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: Ship A',
        `intent: {verbatim: ${JSON.stringify(text)}}`,
        'outcome: done.txt exists',
        'non_goals: [anything else]',
        `cleo: {tasks: [${task}]}`,
        'criteria:',
        ...Array.from(
          { length: 252 },
          (_, i) =>
            `  - {id: C${i + 1}, statement: File ${i} exists, check: {kind: file, path: file-${i}.txt}}`,
        ),
        'invariants:',
        '  - {id: I1, statement: Keep one, check: {kind: file, path: .cleo/project.json}}',
        '  - {id: I2, statement: Keep two, check: {kind: file, path: .cleo/project-id}}',
        'verification: {mode: host}',
        '',
      ].join('\n'),
    );
    const started = run(
      main,
      { CLAUDE_CODE_SESSION_ID: HOLDER, CLEO_HOOK_PROVIDER: 'claude-code' },
      'cleo-goal',
      ['start', 'ship-a', '--session', HOLDER, '--json'],
    );
    expect(started.stdout, started.stderr).toContain('"ok":true');
    const before = runOf(main);
    const old = setInCodex(`  ${text}\n`);
    const name = `codex:${old.slice(0, 8)}`;
    const command = ['goal', 'resume', name, '--from', old];
    const refused = cleo(main, NEXT, ...command);
    expect(refused.error, JSON.stringify(refused.error)).toMatchObject({
      code: 'E_GOAL_SAME_WORDS',
      fix: expect.stringContaining('cleo goal resume ship-a'),
      details: {
        native: name,
        managed: { goal: 'ship-a', runId: before.runId, task, plan, total: 254 },
      },
    });
    expect(refused.error.fix).toContain('cleo goal status --open');
    expect(JSON.stringify(refused.error).length).toBeLessThan(1800);
    const open = cleo(main, null, 'goal', 'status', '--open').data.goals;
    expect(open).toHaveLength(2);
    expect(open).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          goal: name,
          sameWords: ['ship-a'],
          continue: 'cleo goal resume ship-a',
        }),
        expect.objectContaining({ goal: 'ship-a', runId: before.runId, sameWords: [name] }),
      ]),
    );
    expect(runOf(main)).toEqual(before);
    expect(readdirSync(join(main, '.cleo', 'goals')).filter((s) => s.startsWith('codex-'))).toEqual(
      [],
    );
    expect(cleo(main, null, 'docs', 'fetch', plan).data.metadata.slug).toBe(plan);
  }, 180_000);

  it('takes every copy of the text along, and goes on when the owner sets it again', () => {
    setInClaude(3);
    setInClaude(4, 'cccccccc-3333-4333-8333-333333333333');
    const session = { CODEX_THREAD_ID: NEXT };
    const command = ['goal', 'resume', 'claude:aaaaaaaa', '--folder', main];
    const moved = cleo(main, session, ...command);
    expect(moved.success, JSON.stringify(moved.error)).toBe(true);
    const first = theGoal();

    // Paused, so that it can be ended at once; its run file stays as it is.
    const file = join(first.folder, 'run.json');
    writeFileSync(file, JSON.stringify({ ...first.run, status: 'paused' }));
    expect(cleo(main, session, 'goal', 'end', first.goal).success).toBe(true);
    expect(cleo(main, null, 'goal', 'status', '--open').data.goals).toEqual([]);
    setInClaude(0);
    const again = cleo(main, session, ...command.slice(0, 3), '--from', HOLDER);
    expect(again.success, JSON.stringify(again.error)).toBe(true);
    // The same run, with all it had.
    expect(theGoal()).toMatchObject({ goal: first.goal, run: { runId: first.run.runId } });

    // Once that run is finished, the goal gets a new one.
    writeFileSync(file, JSON.stringify({ ...first.run, status: 'complete', revision: 99 }));
    setInClaude(0);
    const anew = cleo(main, session, ...command.slice(0, 3), '--from', HOLDER);
    expect(anew.success, JSON.stringify(anew.error)).toBe(true);
    expect(theGoal().goal).toBe(`${first.goal}-2`);
  }, 120_000);

  it('takes the words along that Codex kept in a file (T16689)', () => {
    const folder = join(dir, 'home', '.codex', 'attachments');
    const file = join(folder, '0a1b2c3d-0000-4000-8000-000000000001', 'pasted-text-1.txt');
    const text = `pasted text file: ${file}. Read this file before continuing.`;
    setInCodex(text);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'Paint the made-up house blue.');
    const session = { CLAUDE_CODE_SESSION_ID: NEXT };
    const taken = cleo(main, session, 'goal', 'resume', 'codex:01a2c39a');
    expect(taken.success, JSON.stringify(taken.error)).toBe(true);
    expect(taken.data.handover.ownerText).toContain(text);
    expect(taken.data.handover.ownerText).toContain('Paint the made-up house blue.');
  }, 120_000);

  it('takes two goals of one session over, each into a session of its own', () => {
    setInClaude(3);
    setInClaude(2, HOLDER, 'Paint the garden door green');
    const door = cleo(main, { CODEX_THREAD_ID: NEXT }, 'goal', 'resume', 'claude:aaaaaaaa');
    expect(door.success, JSON.stringify(door.error)).toBe(true);
    // The owner turns back to the first one in the old session.
    setInClaude(1);
    const shop = cleo(main, { CODEX_THREAD_ID: 'third' }, 'goal', 'resume', 'claude:aaaaaaaa');
    expect(shop.success, JSON.stringify(shop.error)).toBe(true);
    const { goals } = cleo(main, null, 'goal', 'status', '--open').data;
    expect(goals).toHaveLength(2);
    expect(new Set(goals.map(({ folder }: { folder: string }) => folder)).size).toBe(2);
  }, 120_000);

  it('is free for a second try when the first could not say which harness it is', () => {
    setInClaude(3);
    const both = { KIMI_CODE_SESSION_ID: 'outer', CODEX_THREAD_ID: NEXT };
    const command = ['goal', 'resume', 'claude:aaaaaaaa'];
    expect(cleo(main, both, ...command).error.code).toBe('E_TAKEOVER_CALLER');
    const taken = cleo(main, both, ...command, '--harness', 'codex');
    expect(taken.success, JSON.stringify(taken.error)).toBe(true);
    expect(theGoal().run.bound).toMatchObject({ harness: 'codex', sessionID: NEXT });
  }, 120_000);

  it('is taken by a harness that was started from the shell of the old session', () => {
    setInClaude(3);
    // The inner shell has the ids of both.
    const session = { CLAUDE_CODE_SESSION_ID: HOLDER, CODEX_THREAD_ID: NEXT };
    const command = ['goal', 'resume', 'claude:aaaaaaaa'];
    expect(cleo(main, session, ...command).error).toMatchObject({
      code: 'E_GOAL_HELD_HERE',
      fix: expect.stringContaining('cleo goal resume claude:aaaaaaaa --harness <'),
    });
    const taken = cleo(main, session, ...command, '--harness', 'codex');
    expect(taken.success, JSON.stringify(taken.error)).toBe(true);
    expect(theGoal().run.bound).toMatchObject({ harness: 'codex', sessionID: NEXT });
  }, 120_000);

  it('has one run when two sessions continue it at the same moment', async () => {
    setInClaude(3);
    const command = ['goal', 'resume', 'claude:aaaaaaaa'];
    // Which of them holds it then is decided by the take-over, as for every goal.
    await Promise.all(
      [{ CODEX_THREAD_ID: NEXT }, { KIMI_CODE_SESSION_ID: 'another' }].map(
        (session) =>
          new Promise<void>((resolve) => {
            execFile('cleo', command, optionsFor(main, session), () => resolve());
          }),
      ),
    );
    const { goal, run: held } = theGoal();
    expect(held.status).toBe('running');
    const folders = readdirSync(join(main, '.cleo', 'goals'));
    expect(folders.filter((name) => name.startsWith('claude-'))).toEqual([goal]);
  }, 120_000);

  it('can be judged in a project whose .cleo files are not in git', () => {
    setInClaude(3);
    expect(cleo(main, NEXT, 'goal', 'resume', 'claude:aaaaaaaa').success).toBe(true);
    const untracked = git('status', '--porcelain', '--untracked-files=all', '.cleo').toString();
    expect(untracked).toContain('?? .cleo/.gitignore');
    const claim = ['claim', '--summary', 'done', '--evidence', 'C1=shop.txt'];
    expect(run(main, NEXT, 'cleo-goal', claim).stdout).toContain('"ok":true');
    const turnEnd = { session_id: NEXT, transcript_path: '', cwd: main, stop_hook_active: false };
    const hook = ['hook', 'stop', '--provider', 'claude-code'];
    const { stdout } = run(main, NEXT, 'cleo', hook, JSON.stringify(turnEnd));
    // No verifier runs here, so C1 stays open; the files of CLEO are no reason for that.
    expect(stdout).toContain('HOST VERDICT');
    expect(stdout).not.toContain('INTEGRITY');
  }, 120_000);

  it('stays with a session that may still work, until the caller names it', () => {
    setInClaude(0);
    const session = { CODEX_THREAD_ID: NEXT };
    const command = ['goal', 'resume', 'claude:aaaaaaaa'];
    expect(cleo(main, session, ...command).error).toMatchObject({
      code: 'E_TAKEOVER_HOLDER_LIVE',
      message: expect.stringContaining(HOLDER),
    });
    expect(existsSync(join(main, '.cleo', 'goals'))).toBe(false);
    expect(cleo(main, session, ...command, '--from', HOLDER).success).toBe(true);
    expect(theGoal().run.bound).toMatchObject({ harness: 'codex', sessionID: NEXT });
  }, 120_000);
});

describe.runIf(RUNS_HERE)('a goal that CLEO Goal splits and combines (T16685)', () => {
  it('is repaired by the command that cleo goal resume prints, once the owner agrees (T16662)', () => {
    mkdirSync(goalIn(main), { recursive: true });
    const file = join(goalIn(main), 'goal.yaml');
    const contract = [
      'schema: goal/v1',
      'id: ship-a',
      'title: Ship A',
      'intent: {verbatim: Ship A}',
      'outcome: one.txt exists',
      'non_goals: [anything else]',
      'criteria:',
      '  - {id: C1, statement: one.txt exists, check: {kind: file, path: one.txt}}',
      'protect:',
      '  - .cleo/**',
      'verification: {mode: host}',
      '',
    ].join('\n');
    writeFileSync(file, contract);
    const args = ['start', 'ship-a', '--session', HOLDER, '--json'];
    expect(run(main, HOLDER, 'cleo-goal', args).stdout).toContain('"ok":true');
    const { data } = cleo(main, NEXT, 'goal', 'resume', 'ship-a', '--from', HOLDER);
    const [, command = ''] =
      / run: (grep .*) \(CLEO Goal 0\.16 or later\)/.exec(data.limits?.join(' ')) ?? [];
    const answer = JSON.parse(run(main, NEXT, 'sh', ['-c', command]).stdout);
    expect(answer).toMatchObject({
      ok: false,
      code: 'E_AMEND_OWNER',
      changes: [expect.stringMatching(/^protect: /)],
      request: { question: expect.stringContaining('CLEO wrote this protection') },
    });
    expect(readFileSync(file, 'utf8')).toBe(contract);
  }, 120_000);

  it('names where each one came from and what it became, from the published runtime', () => {
    mkdirSync(goalIn(main), { recursive: true });
    writeFileSync(
      join(goalIn(main), 'goal.yaml'),
      [
        'schema: goal/v1',
        'id: ship-a',
        'title: Ship A',
        'intent: {verbatim: Ship A}',
        'outcome: every file exists',
        'non_goals: [anything else]',
        'criteria:',
        '  - {id: C1, statement: one.txt exists, check: {kind: file, path: one.txt}}',
        '  - {id: C2, statement: two.txt exists, check: {kind: file, path: two.txt}}',
        'verification: {mode: host}',
        '',
      ].join('\n'),
    );
    const cleoGoal = (args: string[], input = '') => {
      const { stdout, stderr } = run(main, HOLDER, 'cleo-goal', args, input);
      expect(stdout, stderr).toContain('"ok":true');
    };
    const open = () => {
      const { goals } = cleo(main, null, 'goal', 'status', '--open').data;
      return Object.fromEntries(goals.map((row: { goal: string }) => [row.goal, row]));
    };
    cleoGoal(['start', 'ship-a', '--session', HOLDER, '--json']);
    const part = { slug: 'ship-b', title: 'Ship B', outcome: 'two.txt exists', criteria: ['C2'] };
    const split = JSON.stringify({ goals: [part] });
    cleoGoal(['split', 'ship-a', '--plan', '-', '--reason', 'two parts'], split);
    expect(open()).toMatchObject({
      'ship-a': { total: 1, moves: { became: ['ship-b'] } },
      'ship-b': {
        total: 1,
        harness: null,
        state: 'waits for its first session',
        continue: 'cleo goal resume ship-b',
        moves: { from: ['ship-a'] },
      },
    });

    const whole = JSON.stringify({ title: 'Ship all', outcome: 'every file exists' });
    const names = ['ship-a', 'ship-b', '--into', 'ship-all'];
    cleoGoal(['combine', ...names, '--plan', '-', '--reason', 'one again'], whole);
    const goals = open();
    expect(Object.keys(goals)).toEqual(['ship-all']);
    expect(goals['ship-all']).toMatchObject({ total: 2, state: 'waits for its first session' });
    // The first session takes it at once, and is told where it came from.
    const taken = cleo(main, NEXT, 'goal', 'resume', 'ship-all');
    expect(taken.success, JSON.stringify(taken.error)).toBe(true);
    expect(taken.data.moves).toEqual(goals['ship-all'].moves);
    // C2 stood in ship-a before it went to ship-b: "from" names the first place.
    expect(taken.data.moves.from).toEqual(['ship-a']);
  }, 120_000);
});
