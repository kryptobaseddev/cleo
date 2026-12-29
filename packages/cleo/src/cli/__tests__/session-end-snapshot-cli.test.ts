/**
 * `cleo session end` (the path the Claude Code Stop hook runs) takes the
 * session-end SQLite snapshot — in a DETACHED worker, so the command returns
 * without waiting for a VACUUM (T12508).
 *
 * Runs the BUILT CLI (`packages/cleo/dist/cli/index.js`) in a sandbox project
 * with its own `CLEO_HOME`. Skipped, with the reason below, when the CLI has
 * not been built.
 *
 * 1. With the snapshot lock held by someone else, `session end` still returns
 *    at CLI speed (an in-process snapshot would wait for the lock first) and
 *    no snapshot exists yet; once the lock is released, the worker writes it.
 * 2. Five concurrent `session end` calls produce one or two snapshots, not
 *    five: every request made before a snapshot started is covered by it.
 *
 * @task T12508
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withheldRecoveryCommands } from '@cleocode/core/sessions/briefing-recovery';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, '..', '..', '..');
const CLI_DIST = resolve(PKG_ROOT, 'dist', 'cli', 'index.js');
const CLI_DIST_AVAILABLE = existsSync(CLI_DIST);
if (!CLI_DIST_AVAILABLE) {
  process.stderr.write(
    'session-end-snapshot-cli: SKIPPED — packages/cleo/dist is not built (run `pnpm run build`).\n',
  );
}

/** Session end must return well below startup + the ~6.5 s in-process lock wait. */
const FAST_RETURN_MS = 5_000;

let sandbox: string;
let project: string;
let env: NodeJS.ProcessEnv;

/** The caller's environment without any CLEO binding, pointed at the sandbox home. */
function sandboxEnv(home: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('CLEO_') && k !== 'VITEST' && !k.startsWith('VITEST_')) clean[k] = v;
  }
  // CLEO_STEWARD_UNIT_DISABLE: never install the machine's steward unit from a test (T14750).
  return { ...clean, CLEO_HOME: home, XDG_DATA_HOME: home, CLEO_STEWARD_UNIT_DISABLE: '1' };
}

/** Run the built CLI synchronously in the sandbox project. */
function cli(
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): { json: CliEnvelope; ms: number; status: number | null } {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd: project,
    env: { ...env, ...extraEnv },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  const ms = Date.now() - t0;
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  let json: CliEnvelope;
  try {
    json = JSON.parse(line);
  } catch {
    throw new Error(`cleo ${args.join(' ')} → status ${r.status}\n${r.stdout}\n${r.stderr}`);
  }
  return { json, ms, status: r.status };
}

/** Minimal LAFS envelope shape read by this test. */
interface CliEnvelope {
  success: boolean;
  data?: {
    id?: string;
    sessionId?: string;
    ended?: boolean;
    created?: string[];
    job?: { id: string };
    restartHold?: { id: string };
  };
}

/** Start a session and return its id. */
function startSession(name: string): string {
  // `--agent` lets several sessions be active at once (one per agent).
  const { json } = cli(['session', 'start', '--scope', 'global', '--name', name, '--agent', name]);
  const id = json.data?.id;
  if (!json.success || !id) throw new Error(`session start failed: ${JSON.stringify(json)}`);
  return id;
}

const backupDir = (): string => join(project, '.cleo', 'backups', 'sqlite');
const tasksSnapshots = (): string[] =>
  existsSync(backupDir())
    ? readdirSync(backupDir()).filter((f) => /^tasks-\d{8}-\d{6}\.db$/.test(f))
    : [];

/** One outcome line written by the detached worker. */
interface WorkerLine {
  result: { snapshotted: string[]; skipped: string | null } | null;
}

const workerLines = (): WorkerLine[] => {
  const log = join(project, '.cleo', 'logs', 'session-end-snapshot.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8')
    .split('\n')
    .filter((l) => l.startsWith('{') && l.includes('"session-end-snapshot"'))
    .map((l) => JSON.parse(l));
};

/** Poll until `done()` or the deadline. */
async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return done();
}

describe.skipIf(!CLI_DIST_AVAILABLE)('cleo session end — detached snapshot (T12508)', () => {
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'cleo-t12508-cli-'));
    project = join(sandbox, 'project');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(sandbox, 'home'), { recursive: true });
    env = sandboxEnv(join(sandbox, 'home'));
    spawnSync('git', ['init', '-q', '.'], { cwd: project });
    const init = cli(['init', '--quiet']);
    if (!init.json.success) throw new Error(`init failed: ${JSON.stringify(init.json)}`);
  });

  afterEach(async () => {
    // Let any worker finish before removing its project.
    await waitFor(() => !existsSync(join(backupDir(), '.snapshot-gate.lock')), 30_000);
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('T15419: the built passive board pages without recovery and retries stay passive', () => {
    env.CLEO_WARM = '0';
    const session = startSession('incumbent');
    for (const title of ['first area', 'second area']) {
      expect(
        cli(
          [
            'saga',
            'create',
            '--title',
            title,
            '--description',
            'Synthetic project area',
            '--acceptance',
            'inspect claims|read board|page tasks|report stale cursor|retain session',
          ],
          { CLEO_SESSION_ID: session },
        ).json.success,
      ).toBe(true);
    }
    const board = ['session', 'board', '--no-prs', '--no-mbx', '--no-git-page', '--limit', '1'];
    const first = cli(board);
    expect(first.status).toBe(0);
    expect(first.json).toMatchObject({
      success: true,
      meta: { operation: 'session.board' },
      data: {
        mergeQueue: { listing: 'disabled' },
        tasks: { coverage: { limit: 1, returned: 1, nextCursor: expect.any(String) } },
      },
    });
    expect(first.json.data).not.toHaveProperty('recovery');
    const tasks = (response: CliEnvelope) =>
      (response.data as { tasks: { coverage: { nextCursor: string }; items: { id: string }[] } })
        .tasks;
    const page = tasks(first.json);
    const next = [...board, '--cursor', page.coverage.nextCursor];
    const second = cli(next);
    expect(second.json.success).toBe(true);
    expect(tasks(second.json).items).toHaveLength(1);
    expect(tasks(second.json).items[0]!.id).not.toBe(page.items[0]!.id);
    const stale = cli([...next, '--state', 'blocked']);
    expect(stale.status).toBe(6);
    expect(stale.json).toMatchObject({
      success: false,
      error: { codeName: 'E_CURSOR_STALE', fix: expect.stringContaining('cleo session board ') },
    });
    expect(cli(['session', 'board', '--jobs', '--limit', '1']).json.success).toBe(true);
    expect(cli(['session', 'board', '--jobs', '--compact', '--full']).status).toBe(6);
    expect(cli(['session', 'resume']).json.success).toBe(false);
    expect(cli(['resume', ...board.slice(2)]).json.data).toHaveProperty('recovery');
  }, 90_000);

  it('T15364: cold CLI processes retain an unknown-PID hold without inheriting the session', () => {
    env.CLEO_WARM = '0';
    const session = startSession('job-owner');
    const job = ['session', 'job'];
    const added = cli(
      [...job, 'add', '--command', 'watch', '--purpose', 'deploy', '--restart', 'check first'],
      { CLEO_SESSION_ID: session },
    );
    const id = added.json.data?.job?.id;
    if (!id) throw new Error(JSON.stringify(added.json));
    const reason = 'Wait for the release';
    const held = cli([...job, 'hold', id, '--reason', reason], { CLEO_SESSION_ID: session });
    const holdId = held.json.data?.restartHold?.id;
    if (!holdId) throw new Error(JSON.stringify(held.json));

    // Each lookup and release starts a separate CLI with no original agent or session key.
    expect(cli(['briefing']).json.data).toMatchObject({
      resume: {
        registeredJobs: {
          counts: { held: 1, unknown: 0 },
          preview: [{ id, state: 'unknown', holdReason: reason }],
        },
      },
    });
    expect(cli([...job, 'list', '--id', id]).json.data).toMatchObject({
      jobs: [{ id, state: 'unknown', restartHold: { id: holdId, reason } }],
    });
    expect(cli([...job, 'release', id, '--hold-id', holdId]).json.data).toMatchObject({
      id,
      released: holdId,
    });
    expect(cli(['resume', '--limit', '1', '--no-prs', '--no-mbx']).json.data).toMatchObject({
      summary: { registeredJobs: { counts: { held: 0, unknown: 1 } } },
      stoppedJobs: [],
    });
  }, 90_000);

  it('T14963 discloses a truncated action in the session end receipt', () => {
    const id = startSession('long-action');
    const end = cli(['session', 'end', '--next-action', 'x'.repeat(600)], {
      CLEO_SESSION_ID: id,
      CLEO_SESSION_END_SNAPSHOT: 'inline',
    });
    expect(end.json.data).toMatchObject({
      ended: true,
      nextActionTruncation: {
        truncated: true,
        step: 1,
        originalChars: 600,
        limit: 500,
        count: 1,
        warning: expect.stringContaining('600'),
      },
    });
    expect(cli(['session', 'handoff']).json.data).toMatchObject({
      handoff: {
        nextActionChars: 500,
        nextActionTruncation: { truncated: true, count: 1, originalChars: 600 },
      },
    });
  }, 60_000);

  it('T16408: the note of a safestop without --reason is read back from the handoff', () => {
    const id = startSession('safestop');
    const stopped = cli(['safestop', '--handoff', 'SAFESTOP NOTE'], {
      CLEO_SESSION_ID: id,
      CLEO_SESSION_END_SNAPSHOT: 'inline',
    });
    expect(stopped.status).toBe(0);
    expect(stopped.json).toMatchObject({ success: true, data: { sessionEnded: true } });
    expect(cli(['session', 'handoff']).json.data).toMatchObject({
      handoff: { sessionId: id, note: 'SAFESTOP NOTE' },
    });
  }, 60_000);

  it('T16408: --no-session-end keeps the note on the open session, and a blank note is refused', () => {
    const id = startSession('safestop');
    const session = { CLEO_SESSION_ID: id };
    for (const blank of [['--handoff', '  '], ['--handoff']]) {
      const refused = cli(['safestop', ...blank], session);
      expect(refused.status).not.toBe(0);
      expect(refused.json).toMatchObject({
        success: false,
        error: { message: expect.stringContaining('note is empty') },
      });
    }
    expect(cli(['safestop', '--handoff', 'KEPT OPEN', '--no-session-end'], session)).toMatchObject({
      status: 0,
      json: { success: true, data: { sessionEnded: false } },
    });
    expect(cli(['session', 'show', id, '--full']).json.data).toMatchObject({
      status: 'active',
      notes: [expect.stringContaining('KEPT OPEN')],
    });
  }, 60_000);

  it.each([
    [[]],
    [['--no-session-end']],
  ])('T16408: safestop without a session refuses the note (%j)', (flags) => {
    const refused = cli(['safestop', '--handoff', 'SAFESTOP NOTE', ...flags]);
    expect(refused.status).not.toBe(0);
    expect(refused.json).toMatchObject({
      success: false,
      error: {
        message: expect.stringContaining('note was not stored'),
        fix: expect.stringContaining('cleo session start'),
      },
    });
  }, 60_000);

  // The harness names the conversation in the environment, as Claude Code does; no CLEO id is set.
  it('T16411: the pre-compact hook leaves a note that the next briefing of that session shows', () => {
    const own = { CLAUDE_CODE_SESSION_ID: 'claude-precompact-own' };
    const started = cli(['session', 'start', '--scope', 'global', '--name', 'precompact'], own);
    const id = started.json.data?.id;
    if (!id) throw new Error(JSON.stringify(started.json));
    const bin = join(sandbox, 'home', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'cleo'), `#!/bin/sh\nexec '${process.execPath}' '${CLI_DIST}' "$@"\n`, {
      mode: 0o755,
    });
    const hooks = join(sandbox, 'hooks');
    mkdirSync(hooks);
    const templates = resolve(PKG_ROOT, '../adapters/src/providers');
    for (const file of [
      'shared/templates/hooks/cleo-precompact-core.sh',
      'claude-code/templates/hooks/precompact-safestop.sh',
    ])
      copyFileSync(join(templates, file), join(hooks, basename(file)));
    const runHook = (caller: { CLAUDE_CODE_SESSION_ID: string }) =>
      spawnSync('bash', [join(hooks, 'precompact-safestop.sh')], {
        cwd: project,
        env: { ...env, ...caller },
        input: JSON.stringify({ session_id: caller.CLAUDE_CODE_SESSION_ID, trigger: 'auto' }),
        encoding: 'utf-8',
        timeout: 60_000,
      });
    const show = () => cli(['session', 'show', id, '--full']).json.data;

    // Another conversation has no session here: silence, and nothing on this one.
    expect(runHook({ CLAUDE_CODE_SESSION_ID: 'claude-precompact-other' })).toMatchObject({
      status: 0,
      stdout: '',
      stderr: '',
    });
    expect(JSON.stringify(show())).not.toContain('context was compacted');

    const ran = runHook(own);
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout, ran.stderr).toContain('stays open');
    expect(show()).toMatchObject({ status: 'active' });
    const note = 'SYNTHETIC NOTE';
    expect(cli(['safestop', '--no-session-end', '--handoff', note], own).status).toBe(0);
    expect(cli(['briefing', '--full'], own).json.data).toMatchObject({
      sessionNotes: [
        expect.stringContaining('The context was compacted here'),
        expect.stringContaining(note),
      ],
    });
  }, 90_000);

  it('T16411: safestop --commit is refused by name and ends nothing', () => {
    const id = startSession('commit');
    const refused = cli(['safestop', '--commit'], { CLEO_SESSION_ID: id });
    expect(refused.status).not.toBe(0);
    expect(refused.json).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('--commit was removed') },
    });
    expect(cli(['session', 'show', id, '--full']).json.data).toMatchObject({ status: 'active' });
  }, 60_000);

  it('returns at CLI speed and the snapshot appears afterwards', async () => {
    const id = startSession('fast-return');
    // Someone else holds the snapshot lock: an in-process snapshot would
    // have to wait for it before `session end` could return.
    const lockDir = join(backupDir(), '.snapshot-gate.lock');
    mkdirSync(lockDir, { recursive: true });

    const { json, ms } = cli(['session', 'end'], { CLEO_SESSION_ID: id });
    expect(json.success).toBe(true);
    expect(json.data?.ended).toBe(true);
    expect(ms).toBeLessThan(FAST_RETURN_MS);
    expect(tasksSnapshots()).toEqual([]);

    rmSync(lockDir, { recursive: true, force: true });
    const appeared = await waitFor(() => tasksSnapshots().length === 1, 30_000);
    expect(appeared).toBe(true);
    await waitFor(() => workerLines().length === 1, 10_000);
    expect(workerLines()[0]?.result?.snapshotted).toContain('tasks');
  }, 120_000);

  it('a burst of 5 concurrent session ends yields 1 or 2 snapshots, not 5', async () => {
    const ids = [1, 2, 3, 4, 5].map((i) => startSession(`burst-${i}`));
    const before = workerLines().length;

    await Promise.all(
      ids.map(
        (id) =>
          new Promise<void>((res, rej) => {
            const child: ChildProcess = spawn(process.execPath, [CLI_DIST, 'session', 'end'], {
              cwd: project,
              env: { ...env, CLEO_SESSION_ID: id },
              stdio: 'ignore',
            });
            child.on('error', rej);
            child.on('close', (code) =>
              code === 0 ? res() : rej(new Error(`session end exited ${code}`)),
            );
          }),
      ),
    );

    // Wait until no worker is queued or running, then for the log to settle.
    const marker = join(backupDir(), '.session-end-worker.pending');
    const lock = join(backupDir(), '.snapshot-gate.lock');
    const idle = (): boolean =>
      workerLines().length > before && !existsSync(marker) && !existsSync(lock);
    expect(await waitFor(idle, 90_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(idle()).toBe(true);

    // One queued worker at a time (T12508 spawn marker): 1 or 2 workers ran,
    // not 5, and each one that ran either snapshotted, was covered, or found
    // the first one's copy younger than the minimum age (T16331).
    const lines = workerLines().slice(before);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(2);
    const snapshotted = lines.filter((l) => l.result?.snapshotted.includes('tasks'));
    expect(snapshotted.length).toBeGreaterThanOrEqual(1);
    expect(snapshotted.length).toBeLessThanOrEqual(2);
    for (const l of lines) {
      if (!l.result?.snapshotted.includes('tasks')) {
        expect(['covered', 'recent-copy']).toContain(l.result?.skipped);
      }
    }
  }, 180_000);

  it('T15369: an independent lead finds the handoff without an old session or task ID', () => {
    const owner = startSession('outgoing');
    const session = { CLEO_SESSION_ID: owner };
    const saga = cli(
      [
        'saga',
        'create',
        '--title',
        'Recovery',
        '--description',
        'Cold start fixture',
        '--acceptance',
        'Board|Ready|Handoff|Blocker|Next',
      ],
      session,
    ).json;
    const parent = saga.data?.created?.[0];
    if (!parent) throw new Error(JSON.stringify(saga));
    const tasks = Array.from({ length: 30 }, (_, i) => ({
      title: 'Recovery workstream ' + i,
      type: 'epic',
      description: `Recover stream ${i}.`,
      acceptance: [
        'Checkpoint is visible',
        'The handoff identifies the workstream',
        'The blocker is preserved',
        'Both next actions are available',
        'Recovery needs no outgoing session ID',
      ],
    }));
    const batch = ['add-batch', '--parent', parent, '--params', JSON.stringify({ tasks })];
    expect(cli([...batch, '--dry-run'], session).json.data).toMatchObject({ insertedCount: 0 });
    const seeded = cli(batch, session).json;
    expect(seeded.success, JSON.stringify(seeded)).toBe(true);
    const note = 'Review the published change. ' + '历史记录。'.repeat(440);
    const next = 'Check queue';
    const later = 'Report queue state';
    const wait = 'Wait for independent review';
    const end = cli(
      [
        'session',
        'end',
        '--note',
        note,
        '--next-action',
        next,
        '--next-action',
        later,
        '--blocker',
        wait,
      ],
      { CLEO_SESSION_ID: owner },
    );
    expect(end.json.data?.ended).toBe(true);
    const fresh = join(sandbox, 'new-home');
    mkdirSync(fresh);
    env = sandboxEnv(fresh);
    const incoming = cli(['session', 'start', '--agent', 'incoming', '--briefing']);
    expect(incoming.json.success).toBe(true);
    expect(incoming.json.data?.id).not.toBe(owner);
    const handoff = {
      note: expect.stringMatching(/^Review the published change/),
      nextAction: next,
      continuation: { nextActions: [next, later], blockers: [wait] },
    };
    expect(incoming.json.data).toMatchObject({ briefing: { lastSession: { handoff } } });
    const brief = cli(['briefing']).json.data;
    expect(brief).toMatchObject({ lastSession: { handoff }, _truncated: true });
    expect(Object.keys(brief ?? {}).slice(0, 2)).toEqual(['resume', 'lastSession']);
    const full = cli(['briefing', '--full']).json.data as Record<string, unknown>;
    expect(full['lastSession']).toMatchObject({
      handoff: { ...handoff, nextActionChars: next.length },
    });
    expect(full['resume']).toMatchObject({ totals: { all: tasks.length + 1 } });
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(8192);
    const commands = withheldRecoveryCommands({ _withheld: { currentGuidance: 1024 } }, 'global');
    const scoped = commands?.['currentGuidance']?.split(' ').slice(1);
    expect(scoped).toBeDefined();
    const read = spawnSync(process.execPath, [CLI_DIST, ...(scoped ?? [])], {
      cwd: project,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(read.status, read.stdout).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual(full['currentGuidance']);
    for (const key of Object.keys(full)) {
      const pointer = '/data/' + key;
      const { stdout, status } = spawnSync(
        process.execPath,
        [CLI_DIST, 'briefing', '--field', pointer],
        { cwd: project, env, encoding: 'utf8', timeout: 60_000 },
      );
      expect(status, pointer).toBe(0);
      if (key === 'resume') expect(JSON.parse(stdout)).toEqual(full[key]);
    }
  }, 90_000);
});
