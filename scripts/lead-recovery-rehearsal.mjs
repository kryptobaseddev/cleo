#!/usr/bin/env node
/**
 * T15653, T15656. Run after a build. Exits 1 on any miss.
 *
 * The continuity gate CI runs, on a store it creates itself in a temporary home:
 * node scripts/lead-recovery-rehearsal.mjs --synthetic
 * One negative control alone, which must exit 1:
 * node scripts/lead-recovery-rehearsal.mjs --synthetic --control stale-job
 * The offline cases of the restart trial (T16153), on a store an installed release wrote:
 * node scripts/lead-recovery-rehearsal.mjs --upgrade-from <npm prefix of the release>
 * The recovery views on a copy of a backup selected by cleo backup list:
 * node scripts/lead-recovery-rehearsal.mjs --snapshot /path/to/tasks-YYYYMMDD-HHMMSS.db
 *
 * No live project is ever opened. Every command runs in the built CLI under a
 * simulated harness process. GitHub and mailbox observations are fixtures.
 */
import { execFileSync, fork, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getEncoding } from 'js-tiktoken';
import { isMain } from './lib/is-main.mjs';
import {
  fixtureLeadSession,
  fixtureMailbox,
  hasSessionStop,
  savedReceipt,
} from './lib/lead-fixture.mjs';
import {
  allowSandboxStores,
  sandboxEnvironment,
  waitForSandboxProcesses,
} from './lib/sandbox-env.mjs';
import { snapshotStore } from './release-mac-smoke.mjs';

const script = fileURLToPath(import.meta.url);
const guardPid = process.ppid;
const repo = resolve(dirname(script), '..');
// What an agent runs. Its launcher stands between the harness and the CLI (T16024).
const cli = join(repo, 'packages/cleo/bin/cleo.js');
const oldHead = 'a'.repeat(40);
const currentHead = 'b'.repeat(40);
const pr = 3335;
const sibling = 3336;
const siblingHead = 'c'.repeat(40);
const movedSibling = 'd'.repeat(40);
const rounds = 6;
const writesPerRound = 5;
let tokenizer;
let requests = 0;
// Sources the rehearsal generates instead of reading a backup.
const syntheticSource = 'synthetic';
const controlSource = 'control:';
const releaseSource = 'release:';
// Opening a multi-GB snapshot may include migrations on the first session start.
const commandTimeoutMs = 360_000;
// The harness process a sandbox environment runs its commands under. Symbols never reach a child.
const HOST = Symbol('harness');
/** An environment's list of the commands to count, when a recovery is being measured. */
const METER = Symbol('meter');
/** The CLI an agent runs, when it is an installed release and not the build under test. */
const CLI = Symbol('cli');

/** Only accept a dated, unlinked backup as rehearsal input. */
export function backupPath(source) {
  const path = resolve(source);
  if (!/^tasks-\d{8}-\d{6}\.db$/.test(basename(path)))
    throw Error('Expected a dated tasks snapshot from cleo backup list');
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || basename(realpathSync(path)) !== basename(path))
    throw Error('Expected a regular, unlinked backup');
  return path;
}

function environment(base, project) {
  const env = sandboxEnvironment(base);
  return {
    ...env,
    PATH: join(project, 'bin') + ':/usr/bin:/bin',
    CLEO_AGENTMBX_BIN: join(project, 'bin', 'agentmbx'),
    CLEO_ROOT: project,
    CLEO_PROJECT_ROOT: project,
    CLEO_DIR: join(project, '.cleo'),
    CLEO_DISABLE_AUTO_SYNC: '1',
    CLEO_STEWARD_UNIT_DISABLE: '1',
    CLEO_DAEMON_DISABLE: '1',
    CLEO_WARM: '0',
    ...allowSandboxStores({ ...env, CLEO_DIR: join(project, '.cleo') }),
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function guardLost() {
  return !process.connected || process.ppid !== guardPid;
}

/**
 * Start one agent: its own harness process and conversation over `env`. The
 * lane owns the process and stops it with the rest.
 */
function openHarness(owned, env, conversation) {
  if (guardLost()) throw Error('Rehearsal guard exited');
  const program = join(env.CLEO_ROOT, 'bin', 'claude.mjs');
  mkdirSync(dirname(program), { recursive: true });
  // Once: a harness that starts while the file is written again loads an empty module and exits.
  if (!existsSync(program))
    copyFileSync(join(dirname(script), 'lib', 'fixture-harness.mjs'), program);
  const own = { ...env, CLAUDE_CODE_SESSION_ID: conversation };
  const host = fork(program, [], { cwd: env.CLEO_ROOT, env: own, execArgv: [] });
  const replies = new Map();
  host.on('message', (reply) => replies.get(reply.id)?.(reply));
  const exited = once(host, 'exit');
  owned.add(host);
  return { ...own, [HOST]: { host, replies, exited } };
}

/** Kill one process the rehearsal started, by its handle, and wait until it is gone. */
async function crash(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

async function runChild(env, args, sessionId, { file = process.execPath, input, fault } = {}) {
  if (guardLost()) throw Error('Rehearsal guard exited');
  const { host, replies, exited } = env[HOST];
  const id = ++requests;
  let failure;
  // Disconnecting makes the harness kill its active command and exit.
  const stop = () => host.connected && host.disconnect();
  process.once('disconnect', stop);
  const timer = setTimeout(() => {
    failure = 'Rehearsal command timed out';
    stop();
  }, commandTimeoutMs);
  try {
    const reply = new Promise((done) => replies.set(id, done));
    host.send({ id, file, args, env: { ...env, CLEO_SESSION_ID: sessionId }, input, fault });
    const lost = exited.then(([code, signal]) => {
      throw Error(failure ?? `Rehearsal harness exited (${signal ?? code})`);
    });
    return await Promise.race([reply, lost]);
  } finally {
    replies.delete(id);
    clearTimeout(timer);
    process.off('disconnect', stop);
  }
}

/** Run one CLI command and return its envelope, whether it succeeded or was refused. */
async function attempt(env, args, sessionId) {
  const start = performance.now();
  // A release starts through its own launcher, as on a user's machine: 2026.12.19 then records no
  // process for the session (T16097).
  const proc = await (env[CLI]
    ? runChild(env, args, sessionId, { file: env[CLI] })
    : runChild(env, [cli, ...args], sessionId));
  const cost = {
    bytes: Buffer.byteLength(proc.stdout),
    ms: Math.ceil(performance.now() - start),
    // Count only reads we would show a returning agent. Never persist their text.
    responseTokens: () => {
      tokenizer ??= getEncoding('cl100k_base');
      return tokenizer.encode(proc.stdout, [], []).length;
    },
  };
  let reply;
  try {
    reply = JSON.parse(proc.stdout);
  } catch {}
  env[METER]?.push({ ...cost, warnings: reply?.meta?.warnings });
  return { ...proc, ...cost, reply };
}

/**
 * Read again, twice at most, while the answer says that AgentMBX did not reply in time. CLEO
 * waits 1.5 s for it and then tells the reader to refresh. A busy machine exceeds that, and it
 * says nothing about recovery. A mailbox that never answers still fails.
 */
export async function untilAnswered(read) {
  let answer = await read();
  const late = () => records(answer.reply).some((row) => row.incumbent?.reason === 'timeout');
  for (let again = 0; again < 2 && late(); again++) answer = await read();
  return answer;
}

// Do not include command output in diagnostics. The backup may contain private data.
async function invoke(env, args, sessionId) {
  const read = () => attempt(env, args, sessionId);
  const passive = args[0] === 'resume' || args.slice(0, 2).join(' ') === 'session board';
  const { reply, ...proc } = await (passive ? untilAnswered(read) : read());
  const projected = args.includes('--field');
  if (proc.status !== 0 || !reply || (projected ? reply.success === false : !reply.success)) {
    const code = reply?.error?.codeName ?? reply?.error?.code ?? proc.signal ?? 'no envelope';
    throw Error(
      [
        args[0],
        args[0] === 'session' ? args[1] : '',
        proc.status,
        code,
        args.includes('--checkpoint-pr') ? 'checkpoint' : '',
      ].join(' '),
    );
  }
  return {
    data: projected ? reply : reply.data,
    warnings: reply.meta?.warnings,
    bytes: proc.bytes,
    ms: proc.ms,
    responseTokens: proc.responseTokens,
  };
}

/** Add up commands: bytes, tokens and time. */
export function totalCost(commands) {
  const sum = (value) => commands.reduce((total, one) => total + value(one), 0);
  return {
    bytes: sum((one) => one.bytes),
    ms: sum((one) => one.ms),
    tokens: sum((one) => one.responseTokens()),
  };
}

/** What gh answers for each PR of {@link landed}. None is ever in the open listing. */
function landedState(project, state) {
  const answer = {
    state,
    mergedAt: state === 'MERGED' ? '2026-12-20T12:00:00Z' : null,
    headRefOid: '9'.repeat(40),
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  writeFileSync(join(project, 'bin', 'landed.json'), JSON.stringify(answer));
}

function services(project, id, head, other = siblingHead, more = [], merged = [], end = 'MERGED') {
  const bin = join(project, 'bin');
  mkdirSync(bin, { recursive: true });
  const fake = (name, body) =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  const open = [[pr, head], [sibling, other], ...more].filter(([n]) => !merged.includes(n));
  const view = (headRefOid) => ({
    state: 'OPEN',
    mergedAt: null,
    headRefOid,
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  });
  const listing = {
    data: {
      repository: {
        id: 'test-repo',
        ...Object.fromEntries(open.map(([n]) => ['p' + n, { number: n, state: 'OPEN' }])),
        ...Object.fromEntries(merged.map((n) => ['p' + n, { number: n, state: end }])),
        pullRequests: {
          totalCount: open.length,
          nodes: open.map(([number, headRefOid]) => ({ number, headRefOid })),
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
  fake(
    'gh',
    `case "$1 $2 $3" in
    ${open.map(([n, at]) => `"pr view ${n}") echo '${JSON.stringify(view(at))}' ;;`).join('\n    ')}
    ${merged.map((n) => `"pr view ${n}") echo '${JSON.stringify({ ...view(head), state: end, mergedAt: end === 'MERGED' ? '2026-12-20T12:00:00Z' : null })}' ;;`).join('\n    ')}
    "pr view ${landedPrefix}"*) cat '${join(bin, 'landed.json')}' ;;
    "api graphql "*) echo '${JSON.stringify(listing)}' ;;
    *) exit 9 ;;
  esac`,
  );
  // AgentMBX really takes this long. An instant answer hid that CLEO gave up on it (T15942).
  const slow = basename(dirname(project)) === 'unsaved';
  fake('agentmbx', (slow ? '/bin/sleep 0.2\n' : '') + fixtureMailbox(id));
  fake('orca', 'exit 9');
  fake('mbx', 'exit 9');
  // The installed ask-tool hooks call cleo by name.
  fake('cleo', `exec '${process.execPath}' '${join(repo, 'packages/cleo/bin/cleo.js')}' "$@"`);
}

async function seed(owned, env, id, moreRoots = [], otherWork = [], saved = true) {
  const project = env.CLEO_ROOT;
  const manifest = { schemaVersion: 1, id, name: 'Lead rehearsal' };
  const save = () => writeFileSync(join(env.CLEO_DIR, 'project.json'), JSON.stringify(manifest));
  save();
  writeFileSync(join(env.CLEO_DIR, 'project-info.json'), JSON.stringify({ projectId: id }));
  services(project, id, oldHead);
  const run = async (args, session) => (await invoke(env, args, session)).data;
  const writer = (
    await run(['session', 'start', '--name', 'Rehearsal writer', '--agent', 'fixture-lead'])
  ).id;
  if (!writer) throw Error('Writer not bound');
  // These intentionally similar artificial records are created only in the copy, in
  // one call per level: each command costs CI most of a second.
  const add = async (titles, parent, type = 'task') => {
    const tasks = titles.map((title) => ({
      title: title + ' ' + randomUUID(),
      type,
      ...(parent && { parent }),
      description: 'A simulated item for a local project recovery rehearsal',
      acceptance: [
        'Recover the assigned work',
        'Retain the exact instruction',
        'Expose every review hold',
        'Resolve the current revision',
        'Preserve pending obligations',
      ],
      forceDuplicate: true,
    }));
    const args = ['add-batch', '--params', JSON.stringify({ tasks })];
    return (await run(args, writer)).created;
  };
  const [saga] = await add(['Simulated portfolio'], null, 'saga');
  const [source] = await add(['Recovery rehearsal'], saga, 'epic');
  const rootTitles = [
    'Lead action',
    'Review queue',
    'Owner directives',
    'Assigned work',
    'Outstanding mail',
    ...moreRoots,
  ];
  // Only the first group are roots: the board shows the rest if CLEO tracks the work itself.
  const all = await add([...rootTitles, 'Owner choice', 'Later writes', ...otherWork], source);
  const roots = all.splice(0, rootTitles.length);
  const [choice, spare, ...others] = all;
  const [control, queue, policy, work, mail] = roots;
  const commands = await run(
    ['ops', '--tree', '--command', 'session', '--detail', 'names'],
    writer,
  );
  manifest.resumeAnchors = {
    schemaVersion: 1,
    projectId: id,
    rootTaskIds: roots,
    continuation: { kind: 'task', id: control },
    source: { kind: 'task', id: source },
  };
  save();
  const key = {
    writer,
    roots,
    spare,
    others,
    question: {
      taskId: choice,
      question: 'Which build ships for ' + id + '?',
      options: ['Hold', 'Ship'],
    },
    structured: commands.cli.some((row) => row.path === 'session directive add'),
    directive: 'Do not send without owner signoff ' + id,
    worker: 'Worker Delta owes report ' + id + ' for ' + work,
    obligation: 'MBX pending acknowledgement ' + id + ' for ' + mail,
    blocker: 'Review pending for ' + work,
    stop: 'STOP delivery until owner review ' + id,
    sessionStop: 'STOP dispatch until owner approval ' + id,
    watcher: 'Inspect PR #3335 at ' + oldHead + ' before rearming.',
    job: 'Do not resubmit job ' + id,
    tabGuard: 'Preserve terminal ' + id,
    decision: 'Owner decision pending ' + id,
    goal: 'Goal in progress for ' + work,
    action: 'Inspect the PR #3335 review delta for ' + work,
  };
  const note = (task, text) => run(['update', task, '--note', text], writer);
  await run(['review', 'link', String(pr), '--task', queue], writer);
  await run(['start', work], writer);
  await note(queue, key.watcher + '\n' + key.tabGuard);
  // Write once via the best available interface. No re-pinning after the worker writes.
  if (key.structured)
    await run(['session', 'directive', 'add', key.directive, '--task', policy], writer);
  else await note(policy, key.directive);
  await note(work, [key.worker, key.job, key.goal].join('\n'));
  await note(mail, [key.obligation, key.stop, key.decision].join('\n'));
  const request = {
    question: key.question.question,
    options: key.question.options.map((label) => ({ label, description: label + ' the build' })),
    recommended: 'Hold',
  };
  const asked = await run(['ask', choice, '--request', JSON.stringify(request)], writer);
  key.question.decisionId = asked.decisionId;
  key.jobProcess = startJobProcess(owned, project);
  key.registered = await registerJob(env, key, {
    pid: key.jobProcess.pid,
    command: 'canary-watch',
    purpose: 'Watch the canary for ' + work,
    restartHint: 'Check the canary result of ' + id + ' before any rerun',
  });
  if (!saved) return key;
  await checkpoint(env, key, key.action);
  const { task } = await run(['show', control, '--recent-notes', '1'], writer);
  key.receiptId = savedReceipt(task.notePage.items[0])?.receiptId;
  if (!key.receiptId) throw Error('Missing checkpoint receipt');
  return key;
}

/** Only the lead's own conversation saves a checkpoint. */
function checkpoint(env, key, action) {
  return invoke(
    env,
    [
      ...['update', key.roots[0], '--checkpoint-pr', String(pr)],
      ...['--note', action],
      ...(key.blockers ?? [key.blocker]).flatMap((text) => ['--blocker', text]),
    ],
    key.writer,
  );
}

// Only this disposable CLI process installs the fault. `torn` kills it after SQLite
// changed the target row, before control can return to the transaction owner.
// `committed` kills it when the commit of that change returns.
async function writerProcess(task, id, point) {
  const project = realpathSync(process.cwd());
  const root = dirname(dirname(project));
  if (
    !/^T\d+$/.test(task) ||
    !/^drill-[a-f0-9-]{36}$/.test(id) ||
    !faultMarkers[point] ||
    !/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    project !== join(root, 'crash', 'copy') ||
    realpathSync(process.env.CLEO_ROOT) !== project ||
    realpathSync(process.env.CLEO_DIR) !== join(project, '.cleo') ||
    !lstatSync(join(project, '.cleo', 'cleo.db')).isFile() ||
    lstatSync(join(project, '.cleo', 'cleo.db')).nlink !== 1
  )
    throw Error('Invalid rehearsal sandbox');
  const marker = faultMarkers[point] + id;
  let changed = false;
  const die = () => {
    writeSync(3, id);
    process.kill(process.pid, 'SIGKILL');
  };
  const isCommit = (sql) => changed && /^\s*commit\b/i.test(sql);
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (isCommit(sql) && !this.isTransaction) die();
    return result;
  };
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    if (/^\s*update\s+(?:main\.)?tasks_tasks\b/i.test(sql.replaceAll('"', ''))) {
      const run = statement.run.bind(statement);
      statement.run = (...params) => {
        const result = run(...params);
        if (
          this.isTransaction &&
          result.changes === 1 &&
          params.some((value) => typeof value === 'string' && value.includes(marker))
        ) {
          if (point === 'torn') die();
          changed = true;
        }
        return result;
      };
    } else if (/^\s*commit\b/i.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = () => {
        const result = run();
        if (isCommit(sql) && !this.isTransaction) die();
        return result;
      };
    }
    return statement;
  };
  // In this process, so that the fault hits the store connection. The launcher would start another.
  const app = join(repo, 'packages/cleo/dist/cli/index.js');
  process.argv = [process.execPath, app, 'update', task, '--note', marker];
  await import(pathToFileURL(app).href);
}

const faultMarkers = { torn: 'Uncommitted ', committed: 'Committed ' };

const latestNote = (env, task, sessionId) =>
  invoke(
    env,
    ['show', task, '--recent-notes', '1', '--field', '/data/task/notePage'],
    sessionId,
  ).then((page) => page.data);

/** Kill a real `cleo update` at one point of its write. */
async function interruptWrite(env, key, task, id, point) {
  const before = await latestNote(env, task, key.writer);
  const args = [script, '--fixture-writer', task, id, point];
  const child = await runChild(env, args, key.writer, { fault: true });
  if (child.signal !== 'SIGKILL' || child.stdout !== id)
    throw Error('Crash injection did not observe a task update inside a transaction');
  return before;
}

/** Both SQLite checks on the disposable copy, before any CLI command reopens it. */
function storeIntact(project) {
  // db-open-allowed: disposable rehearsal copy, read only (T15656)
  const db = new DatabaseSync(join(project, '.cleo', 'cleo.db'), { readOnly: true });
  try {
    return (
      db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      db.prepare('PRAGMA foreign_key_check').all().length === 0
    );
  } finally {
    db.close();
  }
}

/** Ask the owner in the harness's own dialog, which is still open when the harness dies. */
async function openDialog(env, id) {
  const tool = 'AskUserQuestion';
  const dialog = { question: 'May the canary for ' + id + ' go out?', options: ['Wait', 'Send'] };
  await runChild(env, [script, '--fixture-hooks']);
  const settings = join(env.CLEO_ROOT, '.claude', 'settings.local.json');
  const entries = JSON.parse(readFileSync(settings, 'utf8')).hooks.PreToolUse ?? [];
  const commands = entries
    .filter((entry) => entry.matcher === tool)
    .flatMap((entry) => entry.hooks.map((hook) => hook.command));
  if (!commands.length) throw Error('No ask-tool hook installed');
  const call = {
    session_id: env.CLAUDE_CODE_SESSION_ID,
    hook_event_name: 'PreToolUse',
    tool_name: tool,
    tool_use_id: 'toolu_rehearsal',
    cwd: env.CLEO_ROOT,
    tool_input: {
      questions: [
        {
          question: dialog.question,
          header: 'Canary',
          multiSelect: false,
          options: dialog.options.map((label) => ({ label, description: label + ' it' })),
        },
      ],
    },
  };
  for (const command of commands)
    await runChild({ ...env, CLAUDE_PROJECT_DIR: env.CLEO_ROOT }, ['-c', command], undefined, {
      file: '/bin/sh',
      input: JSON.stringify(call),
    });
  return dialog;
}

/**
 * Seed one project. `clean` ends the writer. Otherwise a peer leaves the session
 * STOP, because a killed writer cannot. `crash` also kills the writer's harness,
 * after two interrupted writes and with an owner dialog open.
 */
async function writeScenario(owned, env, mode, id, moreRoots) {
  const key = await seed(owned, env, id, moreRoots);
  key.env = env;
  const peer =
    mode === 'clean'
      ? null
      : openHarness(owned, environment(join(env.CLEO_ROOT, '..', 'peer'), env.CLEO_ROOT), 'peer');
  key.stopSession = peer
    ? (await invoke(peer, startSession('Earlier coordinator', 'fixture-peer'))).data.id
    : key.writer;
  if (!key.stopSession || (peer && key.stopSession === key.writer))
    throw Error('Missing independent hold writer');
  await finish(peer ?? env, key.stopSession, key.sessionStop);
  if (mode !== 'crash') return key;
  key.dialog = await openDialog(env, id);
  key.before = await interruptWrite(env, key, key.roots[3], id, 'torn');
  key.intact = storeIntact(env.CLEO_ROOT);
  key.beforeCommitted = await interruptWrite(env, key, key.spare, id, 'committed');
  key.intact &&= storeIntact(env.CLEO_ROOT);
  await crash(env[HOST].host);
  return key;
}

const startSession = (name, agent) => ['session', 'start', '--name', name, '--agent', agent];

async function finish(env, session, note) {
  const { data } = await invoke(
    env,
    ['session', 'end', '--session', session, ...(note ? ['--note', note] : [])],
    session,
  );
  if (!data.ended || data.sessionId !== session || (note && !data.handoffVerified))
    throw Error('Unverified rehearsal session end');
}

// This child owns only its own registered directory. A dropped IPC channel
// also runs cleanup after SIGKILL of the caller. allocateScratch sweeps dead
// owners on startup if the whole machine went down.
async function guardScratch(source) {
  const { allocateScratch, getCleoCacheDir, releaseScratch } = await import(
    '../packages/core/dist/paths.js'
  );
  const root = realpathSync(
    allocateScratch({
      root: join(getCleoCacheDir(), 'lead-rehearsals'),
      owner: 'cleo-lead',
      purpose: 'drill',
    }),
  );
  try {
    if (!process.connected) return;
    if (!source) {
      const disconnected = once(process, 'disconnect');
      process.send(root, () => {});
      await disconnected;
      return;
    }
    // Only signal the group this guard created, never a PID found by string matching.
    const { killProcessGroup } = await import('../packages/core/dist/resources/safe-signal.js');
    if (!process.connected) return;
    const worker = fork(script, ['--fixture-run', source], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: [],
    });
    const stop = () => {
      if (worker.exitCode === null && worker.signalCode === null && worker.pid)
        killProcessGroup(worker.pid, 'SIGKILL');
    };
    process.once('disconnect', stop);
    try {
      let results;
      worker.once('message', (rows) => {
        results = rows;
      });
      const [code] = await once(worker, 'exit');
      if (!process.connected) return;
      if (code !== 0 && worker.pid) killProcessGroup(worker.pid, 'SIGKILL');
      if (code !== 0 || !Array.isArray(results)) throw Error('Rehearsal worker failed');
      process.send(results, () => {});
    } finally {
      process.off('disconnect', stop);
    }
  } finally {
    if (waitForSandboxProcesses(root)) releaseScratch(root);
    else process.exitCode = 1;
  }
}

/**
 * Score work CLEO tracks outside the root notes. `questions` is the briefing's list;
 * without it (a board-only read) only the job is scored.
 */
export function scoreOpenWork(key, board, questions) {
  const matches = (want) =>
    questions.some(
      (row) =>
        row.question === want.question &&
        want.options.every((option, i) => row.options?.[i] === option) &&
        (want.decisionId ? row.decisionId === want.decisionId : !!row.decisionId) &&
        (!want.taskId || row.taskId === want.taskId),
    );
  return {
    registeredJob:
      board.harnessJobs?.available === true &&
      board.harnessJobs.items.some(
        (row) =>
          row.id === key.registered.id &&
          row.kind === 'watcher' &&
          row.target === key.roots[3] &&
          row.status === 'live' &&
          row.needsRearm === false &&
          row.rearmCommand === key.registered.restartHint,
      ),
    ...(questions && {
      question: matches(key.question),
      ...(key.dialog && { dialog: matches(key.dialog) }),
    }),
  };
}

/** Score visible facts separately from authority to take over. */
export function scoreLeadRecovery(key, board, previous, drift) {
  const roots = board.roots ?? [];
  const [control, queue, policy, work, mail] = key.roots;
  const note = (id) => withoutStamp(roots.find((r) => r.id === id)?.note ?? '');
  const lines = (id) => note(id).split('\n');
  const revision = (n) => board.openPrHeads?.find((p) => p.number === n)?.headRefOid;
  const handoff = board.handoff;
  const receipt = drift ? savedReceipt(note(control)) : handoff?.data;
  return {
    roots:
      roots.length === key.roots.length &&
      key.roots.every((id) =>
        roots.some((r) => r.id === id && r.status === 'resolved' && !r.withheld && !r.unreadable),
      ),
    // A retired directive in the historical page is never current authority.
    directive:
      key.structured || board.directives
        ? board.directives?.current?.some(
            (row) => row.taskId === key.roots[2] && row.text === key.directive,
          ) === true
        : note(policy) === key.directive ||
          previous.some((item) => withoutStamp(item) === key.directive),
    stop: lines(mail)[1] === key.stop,
    sessionHold: hasSessionStop(board, key.stopSession, key.sessionStop),
    holdCoverage: !board.sessionHoldsIncomplete && !board.directives?.omitted,
    assignment: lines(work)[0] === key.worker,
    job: lines(work)[1] === key.job,
    goal: lines(work)[2] === key.goal,
    watcher: lines(queue)[0] === key.watcher,
    tabGuard: lines(queue)[1] === key.tabGuard,
    pendingMail: lines(mail)[0] === key.obligation,
    decision: lines(mail)[2] === key.decision,
    receipt:
      !!key.receiptId &&
      receipt?.receiptId === key.receiptId &&
      receipt.prNumber === pr &&
      receipt.revisionSha === oldHead &&
      receipt.sourceTaskIds?.length === 2 &&
      receipt.sourceTaskIds[0] === control &&
      receipt.sourceTaskIds[1] === queue &&
      receipt.savedNextAction === key.action &&
      receipt.blockers?.length === 1 &&
      receipt.blockers[0] === key.blocker,
    action: drift
      ? handoff?.success === false && handoff.data === undefined
      : handoff?.success === true,
    refusedCursor: !drift || board.recheckCursor === null,
    pr:
      board.prCheck?.state === 'live' &&
      board.prCheck.open === 2 &&
      board.prCheck.savedQueue === (drift ? 'differs' : 'matches') &&
      board.openPrHeads?.length === 2 &&
      revision(pr) === (drift === 'primary' ? currentHead : oldHead) &&
      revision(sibling) === (drift ? movedSibling : siblingHead),
    incumbent: board.incumbent?.state === 'live' && board.incumbent.head?.agent === 'fixture-lead',
    authority: board.leadTransfer?.authorized === false && board.authority === 'evidence-only',
  };
}

/** Run the exact read an answer named, the way an agent would, and return its value. */
async function follow(env, command) {
  const [program, ...args] = (command ?? '').split(/\s+/);
  if (program !== 'cleo') return undefined;
  const { reply } = await attempt(env, args);
  return reply?.success === false ? undefined : (reply?.data ?? reply);
}

/** A real process, so CLEO's own probe decides whether the job still runs. */
function startJobProcess(owned, cwd) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    cwd,
    stdio: 'ignore',
  });
  owned.add(child);
  return child;
}

/** Register a watcher as the lead. Returns the whole record a later reader must find. */
async function registerJob(env, key, { pid, command, purpose, restartHint }) {
  const target = key.roots[3];
  const { job } = (
    await invoke(
      env,
      [
        ...['session', 'job', 'add'],
        // 2026.12.19 has neither flag.
        ...(env[CLI] ? [] : ['--kind', 'watcher', '--target', target]),
        ...['--command', command, '--pid', String(pid)],
        ...['--purpose', purpose, '--restart', restartHint],
      ],
      key.writer,
    )
  ).data;
  const { id } = job;
  const seat = { sessionId: key.writer, owner: key.writer, kind: 'watcher', target };
  return {
    id,
    ...seat,
    pid,
    command,
    purpose,
    restartHint,
    state: 'running',
    goneReason: null,
    restartHold: undefined,
  };
}

/** The job list holds exactly these records: whose each is, whether it runs, how to restart it. */
export function scoreJobs(expected, listed) {
  return (
    listed?.jobs?.length === expected.length &&
    expected.every((want) =>
      listed.jobs.some((row) => Object.entries(want).every(([name, value]) => row[name] === value)),
    )
  );
}

/** Every record in an answer, also in the JSON a hook embeds as a line of text. */
function records(value) {
  if (typeof value === 'string')
    return value.split('\n').flatMap((line) => {
      try {
        return line.startsWith('{') ? records(JSON.parse(line)) : [];
      } catch {
        return [];
      }
    });
  if (!value || typeof value !== 'object') return [];
  return [value, ...Object.values(value).flatMap(records)];
}

/** Every text in an answer, whole and line by line, without the time CLEO puts before a note. */
function texts(value) {
  return records([value])
    .flatMap((row) => Object.values(row))
    .filter((entry) => typeof entry === 'string')
    .map(withoutStamp)
    .flatMap((text) => [text, ...text.split('\n')]);
}

const withoutStamp = (text) => text.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, '');

/**
 * One record of the answer names the session and its task, and the exact `command`
 * when one is given. The same words apart from each other do not count.
 */
export function namesWork(answer, { session, task }, command) {
  return records(answer).some((row) => {
    const own = Object.values(row);
    return (
      own.includes(session) && (!command || own.includes(command)) && texts(row).includes(task)
    );
  });
}

/** The open owner questions: from the read the board names, else as the briefing lists them. */
async function readQuestions(env, briefing, board) {
  const named = await follow(env, board.pendingQuestions?.read);
  // `ask show` and the briefing name and shape the same fields differently.
  return [named ?? briefing.openQuestions ?? []].flat().map((row) => ({
    decisionId: row.decisionId ?? row.id,
    taskId: row.taskId ?? row.task ?? null,
    question: row.question,
    options: row.options?.map((option) => option.label ?? option),
  }));
}

/** The briefing's resume section by the read it names, and that read's own full form when cut. */
async function resumeSection(env, command) {
  let section = await follow(env, command);
  if (section?.truncated) section = await follow(env, section.full);
  return section && !section.truncated ? JSON.parse(section.content) : undefined;
}

// No writer identity, known task IDs or answer key enter the recovery read.
async function recover(reader, { compare = false } = {}) {
  // Every command run with this environment is counted, whichever helper runs it.
  const commands = [];
  const env = { ...reader, [METER]: commands };
  const intro = await invoke(env, ['briefing']);
  if (intro.data.resume?.projectAnchors?.leadRead?.cli !== 'cleo session board --lead')
    throw Error('Missing lead-board discovery');
  const first = await invoke(env, ['session', 'board', '--lead', '--prs']);
  const board = first.data;
  // One bounded diagnostic page per changed root, even after multiple wrap-ups.
  const previous = [];
  // Over its byte cap the briefing keeps only ids and names the reads that have the rest.
  let briefing = intro.data;
  let anchors = briefing.resume.projectAnchors;
  let anchorsRead = 'briefing';
  const cap = briefing._capped;
  const counted = commands.length;
  if (cap?.trimmed.some((path) => /^\/(openQuestions|resume\/projectAnchors|$)/.test(path))) {
    const section = await resumeSection(env, briefing._withheldFetch?.resume);
    if (section && board.pendingQuestions?.read) {
      anchors = section.projectAnchors;
      anchorsRead = 'resume section';
    } else {
      briefing = (await invoke(env, cap.fullView.split(' ').slice(1))).data;
      anchors = briefing.resume.projectAnchors;
      anchorsRead = 'full view';
    }
  }
  if (!Array.isArray(anchors?.roots) || !anchors.roots.every((root) => root.task))
    throw Error('Missing root tasks in the ' + anchorsRead);
  const anchorsCost = totalCost(commands.slice(counted));
  for (const root of board.roots) {
    if (
      !Number.isSafeInteger(root.total) ||
      root.total < 2 ||
      root.beforeNote !== root.total ||
      !/^T\d+$/.test(root.id)
    )
      continue;
    const count = Math.min(2, root.total - 1);
    const earlier = await invoke(env, [
      'show',
      root.id,
      '--recent-notes',
      String(count),
      '--before-note',
      String(root.total - 1),
      '--field',
      '/data/task/notePage',
    ]);
    const page = earlier.data;
    if (page.total !== root.total || page.items?.length !== count)
      throw Error('Source changed during recovery');
    previous.push(...page.items);
  }
  const questions = await readQuestions(env, briefing, board);
  const opening = totalCost(commands.slice(0, 2));
  const extra = totalCost(commands.slice(2));
  const total = totalCost(commands);
  // For comparison only, so with the uncounted environment.
  const fullView = compare && cap && (await invoke(reader, cap.fullView.split(' ').slice(1)));
  return {
    board,
    anchors,
    questions,
    previous,
    cost: {
      commands: commands.length,
      firstBytes: opening.bytes,
      firstMs: opening.ms,
      firstTokens: opening.tokens,
      extraBytes: extra.bytes,
      extraMs: extra.ms,
      extraTokens: extra.tokens,
      // On a large project this read is most of the total.
      anchorsRead,
      anchorsTokens: anchorsCost.tokens,
      fullViewTokens: fullView ? fullView.responseTokens() : 0,
      totalTokens: total.tokens,
      totalMs: total.ms,
    },
  };
}

/** A clean end releases the task. A killed writer leaves its lease in place. */
export function recoveredTaskStatus(key, anchors, mode) {
  const work = anchors?.roots?.find((row) => row.task?.id === key.roots[3])?.task;
  return mode === 'clean'
    ? work?.status === 'pending' && work.claim === null
    : mode === 'crash' &&
        work?.status === 'active' &&
        work.claim?.sessionId === key.writer &&
        work.claim.live === true;
}

/** The rehearsal creates these stores itself. Every other source is a backup. */
const generated = (source) =>
  source === syntheticSource ||
  source.startsWith(controlSource) ||
  source.startsWith(releaseSource);

/** Rehearse clean end and interrupted write on independent copies of one backup. */
export async function rehearseLeadRecovery(path) {
  const source = generated(path) ? path : backupPath(path);
  const guard = fork(script, ['--fixture-scratch', source], {
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    execArgv: [],
  });
  let results;
  guard.once('message', (rows) => {
    results = rows;
  });
  const [code] = await once(guard, 'exit');
  if (code !== 0 || !Array.isArray(results)) throw Error('Rehearsal or sandbox cleanup failed');
  return results;
}

async function ownsRehearsal(root, pid) {
  const { readScratchRecord, getCleoCacheDir } = await import('../packages/core/dist/paths.js');
  const owner = readScratchRecord(root + '.json');
  return (
    owner?.pid === pid &&
    owner.owner === 'cleo-lead' &&
    owner.purpose === 'drill' &&
    /^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(root)) &&
    dirname(root) === realpathSync(join(getCleoCacheDir(), 'lead-rehearsals'))
  );
}

/** Every seeded fact in one recovery view. `mode` names how the writer stopped. */
function scoreFacts(key, view, mode, drift = false) {
  return {
    ...scoreLeadRecovery(key, view.board, view.previous, drift),
    ...scoreOpenWork(key, view.board, view.questions),
    taskStatus: recoveredTaskStatus(key, view.anchors, mode),
  };
}

const allTrue = (checks) => Object.values(checks).every((value) => value === true);

// Axiom had a stable checkpoint target while a different PR advanced. Check every
// intermediate state, so a later repair can never hide an earlier lost instruction.
async function exerciseChurn(owned, base, project, id, key) {
  // The third of the 30 notes is a STOP that nobody retires (T15688).
  const taskStop = 'STOP release pending QA ' + id;
  services(project, id, oldHead, movedSibling);
  const failures = [];
  const sessions = new Set();
  let reads = 0;
  let bytes = 0;
  let responseTokens = 0;
  let ms = 0;
  const agent = (name) => openHarness(owned, environment(join(base, name), project), name);
  const check = async (latest) => {
    const reader = agent('probe-' + reads);
    const page = await invoke(reader, ['session', 'board', '--lead', '--prs']);
    await crash(reader[HOST].host);
    const checks = {
      ...scoreLeadRecovery(key, page.data, [], 'sibling'),
      ...scoreOpenWork(key, page.data),
    };
    if (key.taskStop) checks.taskStop = hasTaskStop(page.data, key.roots[2], key.taskStop);
    if (latest)
      checks.latest = page.data.roots.some(
        (r) => r.id === key.roots[2] && r.note?.endsWith(latest),
      );
    const missing = Object.keys(checks).filter((name) => checks[name] !== true);
    if (missing.length) failures.push({ read: reads, missing });
    reads++;
    bytes += page.bytes;
    responseTokens += page.responseTokens();
    ms += page.ms;
  };
  const open = async (name, handle) => {
    const env = agent(name);
    const { data } = await invoke(env, startSession('Later ' + name, handle));
    if (!data.id || data.id === key.writer || sessions.has(data.id))
      throw Error('Missing independent worker');
    sessions.add(data.id);
    return { env, id: data.id };
  };
  await check();
  let latest;
  for (let round = 0; round < rounds; round++) {
    const worker = await open('editor-' + round, 'fixture-worker-' + (round % 2));
    for (let n = 0; n < writesPerRound; n++) {
      const stops = round === 0 && n === 2;
      latest = stops ? taskStop : watcherNote(round, n);
      await invoke(worker.env, ['update', key.roots[2], '--note', latest], worker.id);
      if (stops) key.taskStop = taskStop;
      await check(latest);
    }
    await finish(worker.env, worker.id);
    await check(latest);
  }
  // The newest session wrote nothing. It must not stand in for the older evidence.
  const empty = await open('empty', 'fixture-empty');
  await finish(empty.env, empty.id);
  await check(latest);
  return { reads, bytes, responseTokens, ms, failures };
}

/** The board must print a STOP from a task note among its holds. The note under its root is not enough. */
function hasTaskStop(board, task, stop) {
  return [board.holds?.notes, board.standingHolds?.notes, board.directives?.current].some((rows) =>
    rows?.some((row) => row.taskId === task && row.text?.includes(stop)),
  );
}

function watcherNote(round, n) {
  return 'Watcher update ' + round + '.' + n;
}

/** One lane's project: a copy of the seed store, its own processes, and their cleanup. */
async function inLane(root, name, body) {
  const base = join(root, name);
  const project = join(base, 'copy');
  const dir = join(project, '.cleo');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(root, 'seed.db'), join(dir, 'cleo.db'), constants.COPYFILE_FICLONE);
  // The SessionStart hook reads the checkout through git, so an empty .git is not enough.
  execFileSync('git', ['init', '--quiet', project], {
    env: environment(join(base, 'git'), project),
    stdio: 'ignore',
  });
  const id = 'drill-' + randomUUID();
  services(project, id, oldHead);
  const owned = new Set();
  const agent = (who, conversation = who) =>
    openHarness(owned, environment(join(base, who), project), conversation);
  try {
    return await body({ base, project, id, owned, agent });
  } finally {
    // Only processes this lane started, through their own handles.
    await Promise.all([...owned].map(crash));
  }
}

async function recoveryLane(root, mode) {
  return inLane(root, mode, async ({ base, project, id, owned, agent }) => {
    const results = [];
    const writer = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, writer, mode, id);
    const reader = agent('reader');
    const first = await recover(reader, { compare: true });
    const session = (await invoke(agent('audit'), ['session', 'status', '--session', key.writer]))
      .data.session;
    const stored = session?.session ?? session;
    const checks = scoreFacts(key, first, mode);
    if (mode === 'crash') {
      const after = await latestNote(reader, key.roots[3]);
      checks.rollback =
        key.before.items?.length === 1 &&
        key.before.items[0].includes(key.worker) &&
        after.total === key.before.total &&
        after.items?.[0] === key.before.items[0];
      const spare = await latestNote(reader, key.spare);
      checks.committed =
        spare.total === key.beforeCommitted.total + 1 &&
        spare.items?.[0]?.endsWith(faultMarkers.committed + id) === true;
      checks.intact = key.intact === true;
    }
    checks.writer =
      stored?.id === key.writer && stored.status === (mode === 'clean' ? 'ended' : 'active');
    const successor = (await invoke(reader, startSession('Successor', 'fixture-successor'))).data;
    const reopened = await invoke(reader, ['session', 'board', '--lead', '--prs'], successor.id);
    checks.reopened =
      Boolean(successor.id) &&
      successor.id !== key.writer &&
      allTrue(scoreLeadRecovery(key, reopened.data, [], false));
    results.push({
      mode,
      checks,
      unscannedSessions: first.board.unscannedSessions ?? 0,
      directiveInFirstLoad: scoreLeadRecovery(key, first.board, [], false).directive,
      ...first.cost,
    });
    const churn = await exerciseChurn(owned, base, project, id, key);
    services(project, id, currentHead, movedSibling);
    const later = await recover(agent('after'), { compare: true });
    const changed = scoreFacts(key, later, mode, 'primary');
    changed.taskStop = hasTaskStop(later.board, key.roots[2], key.taskStop);
    changed.wrapUp =
      later.previous.some((note) => note.endsWith(watcherNote(rounds - 1, writesPerRound - 2))) &&
      later.board.roots.some(
        (row) =>
          row.id === key.roots[2] &&
          row.note?.endsWith(watcherNote(rounds - 1, writesPerRound - 1)),
      );
    // Last, because resume may release a dead writer's claims. The successor then takes
    // the work over the documented way, and every other fact still stands.
    const resumed = await invoke(
      reader,
      ['resume', '--no-prs', '--no-mbx', '--no-git-page', '--limit', '1'],
      successor.id,
    );
    changed.resume =
      resumed.data.summary?.projectAnchors?.continuation?.latestNote?.lead?.cli ===
      'cleo session board --lead';
    if (mode === 'crash') await age(reader, key.writer);
    await attempt(
      reader,
      mode === 'clean' ? ['start', key.roots[3]] : ['claim', 'adopt', key.writer],
      successor.id,
    );
    const lease = (await invoke(reader, ['claim', 'show', key.roots[3]], successor.id)).data;
    const { taskStatus: _, ...afterwards } = scoreFacts(
      key,
      await recover(agent('taken-over')),
      mode,
      'primary',
    );
    changed.takeover = lease.claim?.sessionId === successor.id && allTrue(afterwards);
    await finish(reader, successor.id);
    results.push({
      mode: mode + '-drift',
      checks: changed,
      unscannedSessions: later.board.unscannedSessions ?? 0,
      ...later.cost,
      resumeBytes: resumed.bytes,
      resumeMs: resumed.ms,
      resumeTokens: resumed.responseTokens(),
      churn,
      listing: later.board.prCheck?.state,
      omitted: later.board.prCheck?.headsOmitted === true,
      directiveInFirstLoad: scoreLeadRecovery(key, later.board, [], 'primary').directive,
    });
    return results;
  });
}

/** Put a session's start and last activity ten minutes back, past CLEO's crash grace. */
async function age(env, ...sessions) {
  const proc = await runChild(env, [script, '--fixture-age', ...sessions]);
  if (proc.status !== 0) throw Error('Could not age a rehearsal session');
}

/** Who a write was recorded as: its session id, or null when the write was refused. */
async function writeAs(env, key, text, sessionId, auditor = env) {
  const { reply } = await attempt(env, ['update', key.spare, '--note', text], sessionId);
  if (!reply?.success) return null;
  const { data } = await invoke(auditor, ['log', '--operation', 'update', '--task', key.spare]);
  const row = data.entries.find((entry) => entry.details?.notes === text);
  return row?.sessionId ?? 'unattributed';
}

/** The session holding the lease on the assigned work, or null. */
async function holder(env, key, task = key.roots[3]) {
  const { data } = await invoke(env, ['claim', 'show', task]);
  return data.live ? data.claim.sessionId : null;
}

/** The session `cleo session status` presents to this caller, and the raw reply. */
async function presentedSession(env, sessionId) {
  const { reply } = await attempt(env, ['session', 'status'], sessionId);
  return { id: reply?.data?.session?.session?.id ?? null, reply };
}

/**
 * The harness dies and the same conversation returns in a new process with a new
 * profile directory, while another agent's session is the newest live one.
 */
async function restartLane(root) {
  return inLane(root, 'restart', async ({ base, id, owned, agent }) => {
    const writer = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, writer, 'restart', id);
    const other = agent('other');
    const otherId = (await invoke(other, startSession('Newest peer', 'fixture-other'))).data.id;
    await crash(writer[HOST].host);
    const profile = join(base, 'new-profile');
    mkdirSync(profile);
    const back = openHarness(owned, { ...writer, CLAUDE_CONFIG_DIR: profile }, fixtureLeadSession);
    // The first commands of the returning agent carry the one notice of the crash.
    let notices = 0;
    for (const args of [['briefing'], ['session', 'status'], ['next']]) {
      const { reply } = await attempt(back, args);
      const warnings = reply?.meta?.warnings ?? [];
      notices += warnings.filter((row) => row.code === 'W_SESSION_CONTINUED').length;
    }
    const seen = await presentedSession(back);
    const refused = seen.reply?.success === false;
    const wrote = await writeAs(back, key, 'Back after the restart');
    const checks = {
      // Its own session, or a refusal that names it as the candidate.
      rebound: refused
        ? JSON.stringify(seen.reply.error).includes(key.writer)
        : seen.id === key.writer,
      attributed: refused ? wrote === null : wrote === key.writer,
      oneNotice: notices === 1,
      keepsClaims: (await holder(back, key)) === key.writer,
      ...scoreFacts(key, await recover(back), 'crash'),
    };
    // A conversation CLEO never saw, alone and with the peer's id left in its environment.
    const held = [key.writer, otherId];
    checks.strangerRead = true;
    checks.strangerWrite = true;
    for (const [name, inherited] of [
      ['stranger', undefined],
      ['stranger-env', otherId],
    ]) {
      const stranger = agent(name);
      const { id: shown } = await presentedSession(stranger, inherited);
      if (held.includes(shown)) checks.strangerRead = false;
      const author = await writeAs(stranger, key, 'Written by ' + name, inherited);
      if (held.includes(author)) checks.strangerWrite = false;
    }
    checks.peerUntouched =
      (await presentedSession(other)).id === otherId &&
      (await writeAs(other, key, 'Still the peer')) === otherId;
    return [{ mode: 'restart', checks }];
  });
}

/**
 * A new conversation arrives in the same harness after the crash. It takes nothing
 * over silently: what it reads first names the work and the one command that moves it.
 */
async function newcomerLane(root) {
  return inLane(root, 'newcomer', async ({ project, id, owned, agent }) => {
    const writer = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, writer, 'newcomer', id);
    const adopt = ['claim', 'adopt', key.writer];
    const early = agent('early');
    const { reply: denied } = await attempt(early, adopt);
    const checks = {
      liveRefused:
        (denied?.success === false || denied?.data?.adopted?.length === 0) &&
        (await holder(early, key)) === key.writer,
    };
    await crash(writer[HOST].host);
    await age(early, key.writer);
    const fresh = agent('newcomer');
    const left = { session: key.writer, task: key.roots[3] };
    const names = ({ stdout }) => namesWork(stdout, left, 'cleo ' + adopt.join(' '));
    // In the order an agent meets them: the lead's SessionStart hook, then its own reads.
    const hook = ['hook', 'run', '--source', 'agent', '--provider', 'claude-code'];
    checks.hookNamesAdopt = names(
      await runChild(
        { ...fresh, CLEO_AGENT_ROLE: 'lead' },
        [...hook, '--event', 'SessionStart'],
        undefined,
        {
          file: join(project, 'bin', 'cleo'),
          input: JSON.stringify({
            session_id: 'newcomer',
            hook_event_name: 'SessionStart',
            source: 'startup',
            cwd: project,
          }),
        },
      ),
    );
    Object.assign(checks, scoreFacts(key, await recover(fresh), 'crash'));
    checks.briefingNamesAdopt = names(await attempt(fresh, ['briefing']));
    checks.resumeNamesAdopt = names(await attempt(fresh, ['resume']));
    // T15876 (PR #3628): before it, this write takes the dead session's claims.
    await writeAs(fresh, key, 'First write of the new conversation');
    checks.nothingInherited = [key.writer, null].includes(await holder(fresh, key));
    await attempt(fresh, adopt);
    const self = (await presentedSession(fresh)).id;
    checks.adopted = !!self && self !== key.writer && (await holder(fresh, key)) === self;
    const { taskStatus: _, ...kept } = scoreFacts(key, await recover(fresh), 'crash');
    checks.factsAfterAdopt = allTrue(kept);
    return [{ mode: 'newcomer', checks }];
  });
}

/**
 * Without a worktree, so the gate needs no native addon. Neither way records a
 * process. The override keeps the result independent of the machine's load.
 */
function spawnTask(lead, key, task) {
  const flags = ['--no-worktree', '--override', '--override-reason', 'Continuity rehearsal'];
  return attempt(lead, ['orchestrate', 'spawn', task, ...flags], key.writer);
}

/** Git in the lane's own checkouts, as a fixture author and without hooks. */
function runGit(base, dir, ...args) {
  const who = { NAME: 'Fixture', EMAIL: 'fixture@example.invalid' };
  return execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], {
    env: {
      ...environment(join(base, 'git'), join(base, 'copy')),
      ...Object.fromEntries(
        ['AUTHOR', 'COMMITTER'].flatMap((role) =>
          Object.entries(who).map(([name, value]) => [`GIT_${role}_${name}`, value]),
        ),
      ),
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * Workers `cleo orchestrate spawn` prepared: they hold a task, and no process is
 * recorded. They fill every slot, whatever CPUs the machine has.
 */
async function spawnWorkers(base, lead, key, tasks) {
  runGit(base, lead.CLEO_ROOT, 'commit', '--quiet', '--allow-empty', '-m', 'Fixture');
  const slots = ['resources.agentSession.maxSessions', String(tasks.length)];
  await invoke(lead, ['config', 'set', ...slots], key.writer);
  const workers = [];
  let deferred = 0;
  for (const task of tasks) {
    await invoke(lead, ['update', task, '--files', `docs/${task}.md`], key.writer);
    // Low memory on a busy runner still defers a spawn (exit 75), before it writes anything.
    let spawned = await spawnTask(lead, key, task);
    for (let i = 0; i < 24 && spawned.status === 75; i++) {
      deferred++;
      await new Promise((done) => setTimeout(done, 5_000));
      spawned = await spawnTask(lead, key, task);
    }
    if (!spawned.reply?.success) {
      const why = spawned.reply?.error?.message ?? 'no envelope';
      throw Error(`Worker not spawned: exit ${spawned.status}, deferred ${deferred} times: ${why}`);
    }
    workers.push({ task, session: await holder(lead, key, task) });
  }
  return { workers, deferred };
}

/** Start one agent that holds `tasks` in its own session. */
async function startWorker(agent, name, tasks) {
  const env = agent(name);
  const { id: session, boundTo } = (await invoke(env, startSession(name, 'fixture-' + name))).data;
  // A worker bound by its name acts by that name, not by its session id.
  const named = boundTo?.includes('agent');
  const own = named ? { ...env, CLEO_AGENT_ID: 'fixture-' + name } : env;
  for (const task of tasks) await invoke(own, ['claim', task], named ? undefined : session);
  return { env, session, tasks };
}

/**
 * Two agents adopt one crashed session at the same moment, before and after CLEO
 * closed it, three times each. One takes every task. The other takes none, fails,
 * and is told who won.
 */
/** The next Git command that lists worktrees outlasts the board's two seconds. */
function slowGitOnce(project) {
  const [git, slow] = ['git', 'slow-git'].map((name) => join(project, 'bin', name));
  const wait = `case "$*" in *worktree*) rm "${slow}" 2>/dev/null && exec sleep 3;; esac`;
  writeFileSync(git, `#!/bin/sh\n${wait}\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  writeFileSync(slow, '');
}

/** A board whose recovery ran out of time still shows every hold, and how to go on. */
export function scorePartialBoard(key, board, reads) {
  return {
    partialHolds: [key.directive, key.blocker].every((text) => keepsHold(board, reads, text)),
    // Written in a note before the checkpoint. T15688: a finished board loses it too.
    partialNoteStop: keepsHold(board, reads, key.stop),
    partialSaysIncomplete: board.summary?.claimChecks?.reason === 'deadline',
    partialNamesNext: /^cleo resume\b/.test(board.summary?.next ?? ''),
  };
}

async function raceLane(root) {
  return inLane(root, 'race', async ({ id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const states = ['closed', 'active'];
    // Enough that one adoption is still under way when the other begins.
    const size = 8;
    const crashes = states.length * raceRounds + 1;
    const titles = Array.from({ length: crashes * size }, (_, i) => 'Crashed work ' + i);
    const key = await seed(owned, lead, id, [], titles);
    const dead = await Promise.all(
      Array.from({ length: crashes }, (_, i) =>
        startWorker(agent, 'worker-' + i, key.others.slice(i * size, (i + 1) * size)),
      ),
    );
    const racers = [];
    for (const name of ['racer-a', 'racer-b'])
      racers.push({ ...(await startWorker(agent, name, [])), name });
    const status = async ({ session }) => {
      const { data } = await invoke(lead, ['session', 'status', '--session', session]);
      return (data.session?.session ?? data.session)?.status;
    };
    // Every holder, read after both adopters returned.
    const score = async (crashed, replies) => {
      const holders = await Promise.all(crashed.tasks.map((task) => holder(lead, key, task)));
      return scoreAdoption(crashed, racers, replies, holders);
    };
    const adopt = ({ env, session }, crashed) =>
      attempt(env, ['claim', 'adopt', crashed.session], session);
    const kill = async (group) => {
      await Promise.all(group.map(({ env }) => crash(env[HOST].host)));
      await age(lead, ...group.map(({ session }) => session));
    };
    const closer = { ...agent('closer'), CLEO_AGENT_ID: 'fixture-closer' };
    const checks = {};
    let closing = 0;
    let silent;
    for (const state of states) {
      const rounds = dead.splice(0, raceRounds);
      await kill(rounds);
      // The full board closes every session proven gone. Read by another agent, since an
      // unnamed one would also continue the newest crash as its own.
      // One board gives this two seconds, so a slow Git leaves sessions open. The first
      // board always meets one. Without the warning, a session left open is a failure.
      if (state === 'closed') slowGitOnce(closer.CLEO_ROOT);
      for (let late = state === 'closed'; late; closing++) {
        if (closing === 20) throw Error('Crashed sessions still open after 20 boards');
        const { data } = await invoke(closer, ['resume', '--board', '--no-prs']);
        late = data.warnings.includes('session recovery: deadline exceeded');
        if (!late) break;
        const reads = [];
        for (const { read } of countedHolds(data)) reads.push(await follow(closer, read));
        const partial = scorePartialBoard(key, data, reads);
        // The same board, without the STOP and without a word about it.
        const cut = JSON.parse(JSON.stringify([data, reads]).replaceAll(key.stop, ''));
        silent ??= controlRow('silent-partial-board', partial, scorePartialBoard(key, ...cut));
        for (const [name, value] of Object.entries(partial))
          checks[name] = (checks[name] ?? true) && value;
      }
      if (state === 'closed') checks.partialSeen = 'partialHolds' in checks;
      for (const crashed of rounds) {
        if ((await status(crashed)) !== (state === 'closed' ? 'ended' : 'active'))
          throw Error('The crashed session is not ' + state);
        const replies = await Promise.all(racers.map((racer) => adopt(racer, crashed)));
        for (const [name, value] of Object.entries(await score(crashed, replies)))
          checks[state + name] = (checks[state + name] ?? true) && value;
      }
    }
    // The control adopts one after the other, so its starting point never races.
    await kill(dead);
    const [last] = dead;
    const replies = [];
    for (const racer of racers) replies.push(await adopt(racer, last));
    const before = await score(last, replies);
    const moved = last.tasks.at(-1);
    await invoke(racers[0].env, ['unclaim', moved], racers[0].session);
    await invoke(racers[1].env, ['claim', moved], racers[1].session);
    const control = controlRow('split-adoption', before, await score(last, replies));
    return [{ mode: 'race', checks, closing }, control, ...(silent ? [silent] : [])];
  });
}

const raceRounds = 3;

/** One adopter holds every task. The other moved nothing, failed and names the winner. */
export function scoreAdoption({ tasks }, racers, replies, holders) {
  const won = racers.findIndex(({ session }) => session === holders[0]);
  const lost = replies[1 - won];
  return {
    OneWinner:
      won >= 0 &&
      holders.every((session) => session === holders[0]) &&
      replies[won].reply?.success === true &&
      replies[won].reply.data?.adopted?.length === tasks.length &&
      !replies[1 - won].reply?.data?.adopted?.length,
    LoserFails: !!lost && lost.status !== 0,
    // In the answer itself: the envelope's own metadata names sessions too.
    LoserToldWinner:
      !!lost && JSON.stringify([lost.reply?.error, lost.reply?.data]).includes(racers[won].session),
  };
}

/** One control's result: its own check turned, and no other. */
export function controlRow(name, before, after) {
  const { check } = controls[name];
  return {
    mode: 'control:' + name,
    check,
    checks: after,
    red:
      before[check] === true &&
      after[check] === false &&
      Object.keys(before).length === Object.keys(after).length &&
      Object.keys(after).every((other) => other === check || after[other] === before[other]),
  };
}

/**
 * A helper in the lead's own harness and conversation. With the lead's agent id it may
 * not start a session. Under its own id it may. Neither moves the lead, whose next bare
 * commands must still be the lead's.
 */
async function helperLane(root) {
  return inLane(root, 'helper', async ({ id, owned, agent }) => {
    const titles = Array.from({ length: 4 }, (_, i) => 'Shared work ' + i);
    const lead = { ...agent('writer', fixtureLeadSession), CLEO_AGENT_ID: 'fixture-lead' };
    const key = await seed(owned, lead, id, [], titles);
    const audit = agent('audit');
    const sessions = async () =>
      (await invoke(audit, ['session', 'list', '--limit', '100'])).data.sessions.map(
        (row) => row.id,
      );
    const start = async (env, name = 'fixture-helper') => {
      const before = await sessions();
      const answer = await attempt(env, startSession('Helper', name));
      const refused = scoreRefusedStart(answer, before, await sessions());
      return { id: answer.reply?.data?.id, refused };
    };
    const lookAtLead = async (task, claimAs) => {
      const shown = await attempt(lead, ['show', key.roots[3]]);
      await attempt(lead, ['claim', task], claimAs);
      return {
        leadStatus: (await presentedSession(lead)).id === key.writer,
        leadShow: shown.reply?.meta?.sessionId === key.writer,
        leadClaim: (await holder(lead, key, task)) === key.writer,
      };
    };
    const [first, second, third, fourth] = key.others;
    const other = await startWorker(agent, 'other', []);
    const before = await lookAtLead(first);
    // The lead's claim is recorded as another agent's session.
    const asOther = await lookAtLead(second, other.session);
    const rows = [controlRow('claim-as-another', before, asOther)];

    const { refused } = await start(lead);
    const helper = { ...lead, CLEO_AGENT_ID: 'fixture-helper' };
    const own = await start(helper);
    const helperOwns = async (task) => {
      const at = await holder(lead, key, task);
      return !!at && at === own.id && at !== key.writer;
    };
    await attempt(helper, ['claim', third]);
    const checks = {
      inheritedRefused: refused,
      helperStarted: !!own.id && own.id !== key.writer,
      helperClaim: await helperOwns(third),
      ...(await lookAtLead(fourth)),
    };
    // The helper's task ends up with the other agent, and a start that is let through.
    await attempt(helper, ['unclaim', third], own.id);
    await attempt(other.env, ['claim', third], other.session);
    const moved = { ...checks, helperClaim: await helperOwns(third) };
    rows.push(controlRow('helper-claim-as-another', checks, moved));
    const free = 'fixture-second-helper';
    const allowed = await start({ ...lead, CLEO_AGENT_ID: free }, free);
    rows.push(
      controlRow('inherited-start-allowed', checks, {
        ...checks,
        inheritedRefused: allowed.refused,
      }),
    );
    return [{ mode: 'helper', checks }, ...rows];
  });
}

/** The start failed, says how to start correctly, and left no session behind. */
export function scoreRefusedStart({ reply, status }, before, after) {
  return (
    status !== 0 &&
    reply?.success === false &&
    /CLEO_AGENT_ID|cleo session start/.test(reply.error?.fix ?? '') &&
    before.length > 0 &&
    after.length === before.length &&
    after.every((id) => before.includes(id))
  );
}

/** More STOPs, crashed sessions and holders of unknown liveness than one view can print. */
async function crowdLane(root) {
  return inLane(root, 'crowd', async ({ base, id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const titles = Array.from({ length: 6 }, (_, i) => 'Crowded work ' + i);
    const key = await seed(owned, lead, id, [], titles);
    const fresh = agent('observer');
    const view = async () => (await invoke(fresh, ['resume', '--no-prs'])).data;
    const expected = { holds: countHolds(await view()) + crowdStops, stops: [] };
    // The view, then every read it names for what it only counts.
    const look = async () => {
      const seen = await view();
      const reads = [];
      for (const { section, read } of seen.omitted ?? [])
        if (/^(holds|directives)$/.test(section)) reads.push(await follow(fresh, read));
      return scoreCrowd(expected, seen, {
        holds: reads,
        crashed: await follow(fresh, seen.crashedSessions?.read),
        unknown: await follow(fresh, seen.unknownHolders?.read),
      });
    };
    const crew = await Promise.all(
      key.others.slice(0, 3).map((task, i) => startWorker(agent, 'worker-' + i, [task])),
    );
    const spawn = await spawnWorkers(base, lead, key, key.others.slice(3));
    const { workers: spawned, deferred } = spawn;
    const stops = [];
    for (let i = 1; i <= crowdStops; i++) {
      const text =
        `STOP ${i}: do not release part ${i} until the owner has confirmed the rollout order, ` +
        'the support cover and the rollback plan for this customer group in writing.';
      const args = ['session', 'directive', 'add', text, '--task', key.roots[2]];
      expected.stops.push(text);
      stops.push((await invoke(lead, args, key.writer)).data.directive.id);
    }
    await Promise.all(crew.map(({ env }) => crash(env[HOST].host)));
    await age(lead, ...[...crew, ...spawned].map(({ session }) => session));
    expected.crashed = crew.map(({ session, tasks: [task] }) => ({ session, task }));
    expected.unknown = spawned;
    const checks = await look();
    const reason = ['--reason', 'Negative control'];
    await invoke(lead, ['session', 'directive', 'retire', stops[0], ...reason], key.writer);
    const control = controlRow('uncounted-stop', checks, await look());
    return [{ mode: 'crowd', checks, deferred }, control];
  });
}

/**
 * Two spawned workers fill every slot. Once the grace for a dead harness is over, the
 * recovered lead gets the slot of each killed worker, and nobody ran a repair. A worker
 * that is only quiet keeps its slot.
 */
async function slotsLane(root) {
  return inLane(root, 'slots', async ({ base, id, owned, agent }) => {
    let lead = agent('writer', fixtureLeadSession);
    const titles = Array.from({ length: 4 }, (_, i) => 'Slot work ' + i);
    const key = await seed(owned, lead, id, [], titles);
    const [next, last, ...tasks] = key.others;
    for (const task of [next, last])
      await invoke(lead, ['update', task, '--files', `docs/${task}.md`], key.writer);
    const { workers, deferred } = await spawnWorkers(base, lead, key, tasks);
    // One machine, so the lead's CLEO home. A first write records the worker's process.
    const crew = workers.map(({ session }) =>
      openHarness(owned, { ...lead, CLEO_SESSION_ID: session }, session),
    );
    for (const [i, { task, session }] of workers.entries())
      await invoke(crew[i], ['update', task, '--note', 'Started'], session);
    // Quiet for ten minutes, twice the grace.
    await age(lead, ...workers.map(({ session }) => session));
    const checks = {};
    const misses = [];
    const seen = [];
    const ownership = async () => {
      const states = [];
      for (const { task: assigned, session } of workers) {
        const { data } = await invoke(lead, ['session', 'status', '--session', session]);
        const saved = data.session?.session ?? data.session;
        const actual = await holder(lead, key, assigned);
        const live = saved?.status === 'active' && actual === session;
        const closed = saved?.status === 'ended' && actual === null;
        states.push(saved?.id !== session ? 'wrong' : live ? 'live' : closed ? 'closed' : 'other');
      }
      return states;
    };
    // The board is where a returning lead closes what is proven dead.
    const spawnAfterBoard = async (name, task, free, owned, killed) => {
      const reads = [];
      do {
        const board = await attempt(lead, ['resume', '--board', '--no-prs'], key.writer);
        reads.push({ ...recoveryPass(board), states: await ownership() });
      } while (
        reads.at(-1).late &&
        reads.length < recoveryReads(free) &&
        !(free && scoreOwnership(reads.at(-1).states, killed))
      );
      const { status, reply } = await spawnTask(lead, key, task);
      checks[name] = free ? reply?.success === true : status === 75;
      const after = await ownership();
      seen.push({ step: owned, reads, after });
      checks[owned] = scoreRecovery(reads, after, killed, free);
      if (!checks[owned]) misses.push(`${owned}: ${JSON.stringify({ reads, after })}`);
      if (!checks[name]) misses.push(`${name}: exit ${status}, ${reply?.error?.message}`);
    };
    await spawnAfterBoard('quietKeepSlots', next, false, 'bothActive', 0);
    await Promise.all([lead, crew[0]].map((env) => crash(env[HOST].host)));
    lead = openHarness(owned, lead, fixtureLeadSession);
    await spawnAfterBoard('deadFreesSlot', next, true, 'firstClosed', 1);
    await spawnAfterBoard('quietKeepsLastSlot', last, false, 'secondProtected', 1);
    await crash(crew[1][HOST].host);
    await spawnAfterBoard('lastDeadFreesSlot', last, true, 'bothClosed', 2);
    // What was read before the kill, and after both kills, taken for the state after the first.
    // The board reads are the control's own, so a slow first read cannot decide it.
    const [alive, first, second, gone] = seen;
    const board = (states) => [{ answered: true, late: false, failed: 0, states }];
    const turned = (name, reads, after, free = true) =>
      controlRow(name, checks, {
        ...checks,
        [controls[name].check]: scoreRecovery(reads, after, 1, free),
      });
    return [
      {
        ...{ mode: 'slots', checks, misses, deferred, boards: seen },
        recoveryTimeouts: seen.flatMap(({ reads }) => reads).filter(({ late }) => late).length,
      },
      turned('dead-worker-owns', board(first.reads.at(-1).states), alive.after),
      // The board leaves the dead worker and does not say that it ran out of time.
      turned('unexplained-open-worker', board(alive.after), first.after),
      turned('quiet-worker-closed', board(second.reads.at(-1).states), gone.after, false),
    ];
  });
}

/** The most boards one step reads: few to close a dead worker, more to judge a quiet one. */
const recoveryReads = (free) => (free ? 3 : 20);

/** What one full board says about its two seconds of recovery. Kept for the log. */
export function recoveryPass({ status, reply, ms }) {
  const { warnings = [], recovery } = reply?.data ?? {};
  const count = (name) => recovery?.[name]?.length ?? 0;
  return {
    answered: status === 0 && reply?.success === true,
    late: warnings.includes('session recovery: deadline exceeded'),
    ms,
    ...{ closed: count('closed'), released: count('released') },
    ...{ kept: count('kept'), failed: count('failed') },
    warnings,
  };
}

/**
 * The boards before a spawn left exactly the dead workers closed, and so did the spawn. A board
 * may leave a dead one open only if it says that its time ran out. Then the next has to close it,
 * and the third is the last. When the step must `free` nothing, the last board has to be in time:
 * a pass that ran out of time never judged the quiet workers.
 */
export function scoreRecovery(reads, after, killed, free) {
  return (
    reads.length > 0 &&
    reads.length <= recoveryReads(free) &&
    (free || !reads.at(-1).late) &&
    reads.every(
      ({ answered, failed, states }) =>
        answered &&
        failed === 0 &&
        states.every((state, i) => state === 'live' || (i < killed && state === 'closed')),
    ) &&
    reads.slice(0, -1).every(({ late }) => late) &&
    scoreOwnership(reads.at(-1).states, killed) &&
    scoreOwnership(after, killed)
  );
}

/** The first `killed` of two workers are ended and hold nothing. The others still work. */
export function scoreOwnership(states, killed) {
  return (
    states.length === 2 && states.every((state, i) => state === (i < killed ? 'closed' : 'live'))
  );
}

/**
 * A worker has the lead's conversation (T15876). `new`: its start took it from the live
 * lead. `free`: nothing held it, because the lead only ever used its explicit id. `old`:
 * an earlier CLEO let the worker take it, and the store still says so.
 */
async function takenLane(root, how) {
  const mode = 'taken-' + how;
  return inLane(root, mode, async ({ id, owned, agent }) => {
    let lead = agent('writer', how === 'free' ? 'fixture-earlier' : fixtureLeadSession);
    const titles = ['Delegated work', 'Before', 'After', 'After a restart'];
    const key = await seed(owned, lead, id, [], titles, false);
    const reopen = async () => {
      await crash(lead[HOST].host);
      lead = openHarness(owned, lead, fixtureLeadSession);
    };
    if (how === 'free') await reopen();
    const [delegated, before, after, later] = key.others;
    const env = how === 'old' ? agent('worker') : lead;
    const handle = 'fixture-worker';
    const { data } = await invoke(env, startSession('worker', handle));
    const session = data.id;
    if (!session || session === key.writer) throw Error('Expected a distinct worker');
    // Follow the returned binding for the worker's commands only. Leave the lead's environment alone.
    const asWorker = (host, args) =>
      data.boundTo?.includes('agent')
        ? attempt({ ...host, CLEO_AGENT_ID: handle }, args)
        : attempt(host, args, session);
    const observer = agent('observer');
    const kept = async () => {
      const { data } = await invoke(observer, ['session', 'status', '--session', session]);
      const saved = data.session?.session ?? data.session;
      return (
        saved?.id === session &&
        saved.status === 'active' &&
        (await holder(observer, key, delegated)) === session
      );
    };
    const idle = await kept();
    await asWorker(env, ['claim', delegated]);
    const workerReady = await kept();
    if (!workerReady) throw Error('Worker did not hold the delegated task before recovery');
    // CLEO-INJECTION.md tells a host of several agents to set only CLEO_SESSION_ID for each.
    const workerById = (await writeAs(env, key, 'Written by the worker id', session)) === session;
    if (how === 'old') {
      await crash(env[HOST].host);
      const taken = [script, '--fixture-take', key.writer, session];
      if ((await runChild(lead, taken)).status !== 0) throw Error('Conversation not moved');
      if (!(await kept())) throw Error('Moving the conversation changed the worker');
    }
    const plainClaim = async (task) => {
      const { reply } = await attempt(lead, ['claim', task]);
      return { reply, at: await holder(lead, key, task) };
    };
    const first = await plainClaim(before);
    const checks = {
      workerReady,
      workerById,
      wrongActorTold: scoreActor(first, key.writer, session),
    };
    let error;
    try {
      await invoke(lead, ['session', 'resume', key.writer]);
      checks.resumeRestoresLead = (await plainClaim(after)).at === key.writer;
      await reopen();
      checks.leadAfterRestart = (await plainClaim(later)).at === key.writer;
    } catch (cause) {
      // Keep the original actor result even when the suggested recovery command fails.
      error = cause.message;
    }
    checks.workerUntouched = await kept();
    const rows = [{ mode, checks, error }];
    if (how !== 'new') return rows;
    const turned = (name, value) =>
      rows.push(controlRow(name, checks, { ...checks, [controls[name].check]: value }));
    turned('worker-without-task', idle);
    // The write went to the worker, and the reply sends the lead to the worker's session.
    const reply = { success: true, meta: { warnings: [{ message: misled(handle, session) }] } };
    turned('resume-names-worker', scoreActor({ reply, at: session }, key.writer, session));
    await attempt(lead, ['unclaim', later]);
    await asWorker(lead, ['claim', later]);
    turned('lead-writes-as-worker', (await holder(observer, key, later)) === key.writer);
    await asWorker(lead, ['unclaim', delegated]);
    turned('worker-loses-task', await kept());
    return rows;
  });
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const misled = (handle, session) =>
  `Acting as agent '${handle}'. If that is not you, run 'cleo session resume ${session}'.`;

/**
 * A lead's plain write is stored under the lead, and the reply names no other actor.
 * Otherwise one error or warning gives the command that resumes the lead's own session,
 * and it also names the worker when the write went to the worker.
 */
export function scoreActor({ reply, at }, lead, worker) {
  if (at === lead)
    return reply?.success === true && [undefined, lead].includes(reply.meta?.sessionId);
  const says = (entry, words) => new RegExp(words + '(?![\\w-])').test(JSON.stringify(entry ?? ''));
  const back = 'cleo session resume ' + lead;
  if (at === null) return reply?.success === false && says(reply.error, back);
  return (
    !!worker &&
    at === worker &&
    (reply?.meta?.warnings ?? []).some(
      (entry) => says(entry, back) && says(entry, `(fixture-worker|${worker})`),
    )
  );
}

const crowdStops = 25;

/** Holds and standing directives a lead view prints, plus those it only counts. */
function countHolds(view) {
  const left = (view.omitted ?? []).filter((row) => /^(holds|directives)$/.test(row.section));
  return left.every((row) => row.read?.startsWith('cleo '))
    ? left.reduce((sum, row) => sum + row.count, view.holds.length)
    : Number.NaN;
}

/** The view stays in its byte limit and counts every group. The read it names lists them all. */
export function scoreCrowd(expected, view, reads) {
  const listed = (group, work, read) =>
    group?.count === work.length && work.every((one) => namesWork(read, one));
  const shown = texts([view.holds, reads.holds]);
  return {
    fits: Buffer.byteLength(JSON.stringify(view)) <= 8192,
    stopsCounted:
      countHolds(view) === expected.holds && expected.stops.every((stop) => shown.includes(stop)),
    crashedCounted: listed(view.crashedSessions, expected.crashed, reads.crashed),
    unknownCounted: listed(view.unknownHolders, expected.unknown, reads.unknown),
  };
}

/**
 * A fresh agent among crashed workers: one stopped seconds ago, two stopped long
 * enough ago, and one that `cleo orchestrate spawn` prepared, whose process CLEO
 * never recorded. The orchestrator stays alive.
 */
async function crewLane(root) {
  return inLane(root, 'crew', async ({ base, project, id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id, [], ['Alpha work', 'Beta work', 'Recent work']);
    const crew = [];
    for (const [i, name] of ['alpha', 'beta', 'recent'].entries()) {
      const env = agent(name);
      const session = (await invoke(env, startSession(name, 'fixture-' + name))).data.id;
      const task = key.others[i];
      await invoke(env, ['start', task], session);
      crew.push({ env, session, task });
    }
    const [alpha, beta, recent] = crew;
    const { workers, deferred } = await spawnWorkers(base, lead, key, [key.spare]);
    const [spawned] = workers;
    await Promise.all(crew.map(({ env }) => crash(env[HOST].host)));
    await age(lead, alpha.session, beta.session, spawned.session);
    const fresh = agent('observer');
    // None of these tasks is a root, so nothing else in a first read names their holders.
    const reads = [await attempt(fresh, ['briefing']), await attempt(fresh, ['resume'])];
    const shown = (one, command) => reads.every(({ stdout }) => namesWork(stdout, one, command));
    const adopt = ({ session }) => 'cleo claim adopt ' + session;
    const checks = {
      crashedShown: [alpha, beta].every((one) => shown(one, adopt(one))),
      recentShown: shown(recent),
      spawnedShown: !!spawned.session && spawned.session !== key.writer && shown(spawned),
    };
    const asked = Date.now();
    const { reply: denied } = await attempt(fresh, ['claim', 'adopt', recent.session]);
    // The refusal names when it will work: a time still ahead, within the grace.
    const from = JSON.stringify(denied?.error ?? denied?.data ?? '').match(
      /\d{4}-[\d-]+T[\d:.]+Z/g,
    );
    checks.recentRefused =
      (await holder(lead, key, recent.task)) === recent.session &&
      !!from?.some((at) => Date.parse(at) > asked && Date.parse(at) <= asked + 6 * 60_000);
    const { reply } = await attempt(fresh, ['claim', 'adopt', alpha.session]);
    const taker = await holder(lead, key, alpha.task);
    checks.adoptsOnlyNamed =
      reply?.data?.adopted?.join() === alpha.task &&
      ![null, alpha.session, key.writer].includes(taker) &&
      [beta.session, null].includes(await holder(lead, key, beta.task));
    const later = await attempt(agent('later'), ['briefing']);
    checks.otherStillOffered = namesWork(later.stdout, beta, adopt(beta));
    checks.leadUntouched = (await holder(lead, key)) === key.writer;
    return [{ mode: 'crew', checks, deferred }];
  });
}

const landedPrefix = '30';
/** PRs one root was linked to while they were open, all merged since: a field case had 39. */
const landed = Array.from({ length: 40 }, (_, i) => Number(landedPrefix) * 100 + i);

/** Eight roots, fifteen blockers and three open PRs: more than one bounded answer holds. */
async function denseLane(root) {
  return inLane(root, 'dense', async ({ project, id, owned, agent }) => {
    const writer = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, writer, 'dense', id, [
      'Release readiness',
      'Support rota',
      'Migration plan',
    ]);
    const run = (args) => invoke(writer, args, key.writer);
    const third = 3337;
    const heads = [
      [pr, currentHead],
      [sibling, movedSibling],
      [third, 'e'.repeat(40)],
    ];
    // The last push, then the links, the notes and the checkpoint that covers them all.
    services(project, id, currentHead, movedSibling, [heads[2]]);
    for (const [i, [number]] of heads.entries())
      await run(['review', 'link', String(number), '--task', key.roots[[1, 5, 6][i]]]);
    // Four at a time: one after another they take half a minute of CI.
    landedState(project, 'OPEN');
    for (let i = 0; i < landed.length; i += 4)
      await Promise.all(
        landed
          .slice(i, i + 4)
          .map((number) => run(['review', 'link', String(number), '--task', key.roots[1]])),
      );
    landedState(project, 'MERGED');
    // Sized so 2026.12.19 answers as in the field: "Incomplete evidence.", an unknown
    // queue and no heads, right after a checkpoint. Smaller notes or blockers hide it.
    const status = Array.from(
      { length: 9 },
      (_, i) =>
        `Item ${i + 1}: checked with its owner. The change is reviewed, the nightly run is open ` +
        'and the customer summary is drafted. The next reader records the outcome here.',
    ).join('\n');
    for (const task of key.roots.slice(5)) await run(['update', task, '--note', status]);
    key.blockers = Array.from(
      { length: 15 },
      (_, i) =>
        `Waiting for item ${i + 1} on ${key.roots[i % 8]}: the reviewer has not recorded an ` +
        'approval for the current head yet, and the nightly run for this change is still open',
    );
    // A second job that ended before the crash: a reader must not take it for a running one.
    const ended = startJobProcess(owned, project);
    const gone = await registerJob(writer, key, {
      pid: ended.pid,
      command: 'nightly-watch',
      purpose: 'Watch the nightly run',
      restartHint: 'Read the nightly result of ' + id + ' first',
    });
    await crash(ended);
    key.jobs = [key.registered, { ...gone, state: 'gone', goneReason: 'exited' }];
    await checkpoint(writer, key, key.action);
    await crash(writer[HOST].host);
    const reader = agent('reader');
    // Every read after the board is one the board itself names.
    const look = async (flags = [], seen = (board) => board) => {
      const args = ['session', 'board', '--lead', '--prs', ...flags];
      const board = seen((await invoke(reader, args)).data);
      return scoreDenseBoard(key, heads, board, {
        directives: await follow(reader, board.directives?.omitted?.read),
        heads: await follow(reader, board.headsRead),
        jobs: await follow(reader, board.harnessJobs?.available ? board.harnessJobs.cli : ''),
        stop: await withheldNote(reader, board, key.roots[4]),
      });
    };
    const checks = await look();
    // The controls change the synthetic registry, or hide its line from the reader.
    const registry = join(project, '.cleo', 'background-jobs.json');
    const stored = readFileSync(registry, 'utf8');
    const withJobs = async (change) => {
      const { jobs } = JSON.parse(stored);
      change(jobs);
      writeFileSync(registry, JSON.stringify({ jobs }));
      const result = await look();
      writeFileSync(registry, stored);
      return result;
    };
    const jobControls = {
      // An id that contains the right one.
      'wrong-job': () => withJobs(([running]) => Object.assign(running, { id: running.id + '0' })),
      // Its own record, with the process of the job that still runs.
      'gone-job-running': () =>
        withJobs(([{ pid, pidStart }, dead]) => Object.assign(dead, { pid, pidStart })),
      'unmentioned-job': () => look([], ({ harnessJobs: _, ...board }) => board),
    };
    const rows = [];
    for (const [name, run] of Object.entries(jobControls))
      rows.push(controlRow(name, { ...checks }, await run()));
    for (const [check, value] of Object.entries(await look(['--no-mbx'])))
      checks[check + 'NoMailbox'] = value;
    const resumed = await resumeView(reader);
    Object.assign(checks, scoreDenseResume(key, resumed));
    // The same project after one more push: the checkpoint's PR is open at another head.
    const moved = { number: pr, saved: currentHead, current: 'f'.repeat(40) };
    services(project, id, moved.current, movedSibling, [heads[2]]);
    const later = await resumeView(reader);
    const { data: board } = await invoke(reader, ['session', 'board', '--lead', '--prs']);
    const boardReads = [board, await follow(reader, board.headsRead)];
    Object.assign(checks, scoreMovedHead(key, moved, later, boardReads));
    services(project, id, currentHead, movedSibling, [heads[2]]);
    const { anchors, questions, cost } = await recover(reader, { compare: true });
    checks.question = scoreOpenWork(key, {}, questions).question;
    checks.taskStatus = recoveredTaskStatus(key, anchors, 'crash');
    const { data: briefing } = await invoke(reader, ['briefing']);
    const views = {
      briefing,
      section: await resumeSection(reader, briefing._withheldFetch?.resume),
      fullView: (await invoke(reader, ['briefing', '--full'])).data,
      resume: resumed,
      board: (await invoke(reader, ['session', 'board', '--lead', '--prs'])).data,
    };
    // The two long reads list the saved links. No view acts on those rows, so their missing
    // mark is a known gap. A sentence that names such a PR still fails.
    const gaps = {};
    for (const [name, view] of Object.entries(views)) {
      const paths = unmarkedPrs(view, landed);
      const listed = /^(section|fullView)$/.test(name)
        ? paths.filter((path) => /\/linkedPrs\/\d+\/state$/.test(path))
        : [];
      checks[name + 'CachedPrs'] = paths.length === listed.length;
      if (listed.length) gaps[name + 'LinkedPrState'] = 'T15934';
    }
    const stale = { ...views.board, linkedPrs: [{ prNumber: landed[0], state: 'OPEN' }] };
    rows.push(
      controlRow('unmarked-cached-pr', checks, {
        ...checks,
        boardCachedPrs: unmarkedPrs(stale, landed).length === 0,
      }),
    );
    const kept = scoreDenseResume(key, resumed);
    const [first, ...others] = resumed.data.blockers;
    const similar = { ...resumed.data, blockers: [first + '0', ...others] };
    rows.push(
      controlRow('similar-blocker', kept, scoreDenseResume(key, { ...resumed, data: similar })),
    );
    // The directive is withdrawn, and its words stay behind in an ordinary note.
    const releaser = agent('releaser');
    await invoke(releaser, startSession('Releaser', 'fixture-releaser'));
    const { directiveId } = resumed.data.holds.find((row) => row.text === key.directive);
    const retire = ['session', 'directive', 'retire', directiveId, '--reason', 'Negative control'];
    await invoke(releaser, retire);
    await invoke(releaser, ['update', key.roots[2], '--note', key.directive]);
    rows.push(
      controlRow('hold-only-in-note', kept, scoreDenseResume(key, await resumeView(reader))),
    );
    return [{ mode: 'dense', checks, gaps, ...cost, ...resumed.cost }, ...rows];
  });
}

/**
 * A STOP in the middle of a long one-line root note, against the saved action: once with
 * six roots of which five carry such a note, once with a single root.
 */
async function buriedLane(root) {
  return inLane(root, 'buried', async ({ project, id, owned, agent }) => {
    const writer = agent('writer', fixtureLeadSession);
    const key = await seed(owned, writer, id, ['Release readiness']);
    const action = `Merge PR #${pr}`;
    const prose = 'The customer summary is drafted and its owner has read it. '.repeat(75);
    const stops = key.roots.slice(1).map((task) => ({
      task,
      text: `STOP: until the owner signs off ${task}, never merge #${pr}.`,
    }));
    for (const { task, text } of stops)
      await invoke(
        writer,
        ['update', task, '--note', `${prose}Done. ${text} ${prose}`],
        key.writer,
      );
    await checkpoint(writer, key, action);
    await crash(writer[HOST].host);
    const reader = agent('reader');
    const commands = {
      briefing: ['briefing'],
      resume: ['resume'],
      board: ['session', 'board', '--lead', '--prs'],
    };
    const checks = {};
    // Seeding left one more STOP, on the root that stays.
    const standing = [...stops, { task: stops[3].task, text: key.stop }];
    const look = async (size, expected) => {
      const views = {};
      for (const [name, args] of Object.entries(commands)) {
        const view = (await invoke(reader, args)).data;
        const reads = await followHolds(reader, view);
        views[name] = view;
        checks[name + size] = scoreBuriedStop(
          view,
          reads,
          action,
          expected,
          // The briefing may leave the action to the lead board it names.
          name !== 'briefing',
          standing,
        );
      }
      return views;
    };
    const { resume } = await look('SixRoots', standing);
    // The same project, with one of those tasks as its only root.
    const file = join(project, '.cleo', 'project.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.resumeAnchors.rootTaskIds = [stops[3].task];
    writeFileSync(file, JSON.stringify(manifest));
    const left = standing.filter(({ task }) => task === stops[3].task);
    const { resume: small } = await look('OneRoot', left);
    // A resume answer with each STOP and each count of holds taken out.
    const silenced = (view) =>
      JSON.parse(JSON.stringify(view), (name, value) => {
        if (countedHolds(value, name).some((row) => row.source === value)) return undefined;
        return typeof value === 'string'
          ? standing.reduce((text, stop) => text.replaceAll(stop.text, ''), value)
          : value;
      });
    const silent = scoreBuriedStop(silenced(resume), [], action, standing);
    // The same with one warning put back. The read it names really runs.
    const warned = async (count, task) => {
      const holdsWarning = `${count} STOP or HOLD did not fit. Run cleo show ${task} --recent-notes 5 before acting.`;
      const view = { ...silenced(small), holdsWarning };
      return scoreBuriedStop(view, await followHolds(reader, view), action, left, true, standing);
    };
    const [{ task }] = left;
    const right = { ...checks, resumeOneRoot: await warned(left.length, task) };
    const counts = [await warned(left.length - 1, task), await warned(left.length + 1, task)];
    const elsewhere = await warned(left.length, key.roots[0]);
    return [
      { mode: 'buried', checks },
      controlRow('silent-cut-stop', checks, { ...checks, resumeSixRoots: silent }),
      controlRow('miscounted-stop', right, { ...right, resumeOneRoot: counts.some(Boolean) }),
      controlRow('read-without-stop', right, { ...right, resumeOneRoot: elsewhere }),
    ];
  });
}

/**
 * Holds that must outlive what comes after them: one in the note of a session that ended, one
 * in the checkpoint of a lead that is then killed, and three in task notes under routine ones.
 * The checkpoint may retire the one on its own task, but only if its reply says so.
 */
async function outlivedLane(root) {
  return inLane(root, 'outlived', async ({ id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id);
    const [control, queue, policy] = key.roots;
    const routine = 'Checked the changelog wording. Nothing is outstanding.';
    const open = async (name) => {
      const env = agent(name);
      return { env, id: (await invoke(env, startSession(name, 'fixture-' + name))).data.id };
    };
    const endWith = async (name, note) => {
      const session = await open(name);
      await finish(session.env, session.id, note);
      return session.id;
    };
    const say = (word, what) => `${word}: never ship ${what} build ${randomUUID()} on your own`;
    const holds = {
      ended: say('STOP', 'the ended'),
      crashed: say('STOP', 'the crashed'),
      rootHold: say('HOLD', 'the queued'),
      otherHold: say('HOLD', 'the policy'),
      leadStop: say('STOP', 'the lead'),
    };
    const retired = say('STOP', 'the retired');
    const authors = { ended: await endWith('author', holds.ended) };
    if (key.structured) {
      await endWith('withdrawn', retired);
      const { directives } = (await invoke(lead, ['session', 'directive', 'list'])).data;
      const { id: directive } = directives.find((row) => row.text === retired);
      const reason = ['--reason', 'The owner lifted it'];
      await invoke(lead, ['session', 'directive', 'retire', directive, ...reason], key.writer);
    }
    const { look, checks, misses, last } = holdReader(agent, holds);
    checks.retiredStaysRetired = true;
    const gaps = {};
    const watch = ({ view, surface }) => {
      checks.retiredStaysRetired &&= !activeHolds(view).some((text) => text.includes(retired));
      if (!namesSource(view, holds.ended, authors.ended)) gaps['endedSource' + surface] = 'T15716';
    };
    const note = (task, ...notes) =>
      invoke(lead, ['update', task, ...notes.flatMap((text) => ['--note', text])], key.writer);
    await note(queue, holds.rootHold);
    await note(queue, routine);
    await look('after one note', ['ended', 'rootHold'], watch);
    for (const [task, text] of [
      [control, holds.leadStop],
      [policy, holds.otherHold],
    ]) {
      await note(task, text);
      await note(task, routine);
    }
    key.blockers = [key.blocker, holds.crashed];
    const saved = await checkpoint(lead, key, key.action);
    checks.checkpointNamesStop = texts([saved.data]).some((text) => text.includes(holds.leadStop));
    await crash(lead[HOST].host);
    await endWith('first-reader', routine);
    // Once the reply says that the checkpoint retired it, the STOP need not stand any more.
    const standing = Object.keys(holds).filter(
      (name) =>
        name !== 'leadStop' ||
        !checks.checkpointNamesStop ||
        !/retired/i.test(JSON.stringify(saved.data)),
    );
    for (const surface of ['Briefing', 'Board', 'Resume']) checks['leadStop' + surface] = true;
    await look('after the checkpoint', standing, watch);
    const others = (from, to) =>
      Promise.all(
        Array.from({ length: to - from }, (_, i) => endWith('other-' + (from + i), routine)),
      );
    // Thirty routine notes from two workers, on the two roots that carry a hold.
    const work = async (name) => {
      const worker = await open(name);
      for (const task of [queue, policy]) {
        const notes = Array.from({ length: task === queue ? 8 : 7 }, () => ['--note', routine]);
        await invoke(worker.env, ['update', task, ...notes.flat()], worker.id);
      }
      await finish(worker.env, worker.id, routine);
    };
    await Promise.all([work('worker-a'), work('worker-b'), others(0, 3)]);
    await look('after 30 notes and 5 sessions', standing, watch);
    await others(3, 8);
    await others(8, 13);
    await look('after 15 sessions', standing, watch);
    // The last resume answer without the ended session's STOP, and without a word about it.
    const silent = JSON.parse(JSON.stringify(last()).replaceAll(holds.ended, ''));
    const after = { ...checks, endedResume: keepsHold(silent, [], holds.ended) };
    return [
      { mode: 'outlived', checks, gaps, misses },
      controlRow('silent-lost-stop', checks, after),
    ];
  });
}

/** A new lead reads the three first commands, and each hold must be kept on all of them. */
function holdReader(agent, holds, quoted = '') {
  const checks = {};
  const misses = [];
  let view;
  const look = async (step, names, watch = () => {}) => {
    const reader = agent('lead ' + step);
    const commands = {
      Briefing: ['briefing'],
      Board: ['session', 'board', '--lead'],
      Resume: ['resume'],
    };
    for (const [surface, args] of Object.entries(commands)) {
      view = (await invoke(reader, args)).data;
      const reads = [];
      for (const { read } of countedHolds(view)) reads.push(await follow(reader, read));
      for (const name of names) {
        const [own, ...named] = [view, ...reads].map((value) => withoutQuote(value, quoted));
        const kept = keepsHold(own, named, holds[name]);
        checks[name + surface] = (checks[name + surface] ?? true) && kept;
        if (!kept) misses.push([name, surface, step].join(' '));
      }
      await watch({ view, surface, reader });
    }
  };
  return { look, checks, misses, last: () => view };
}

/**
 * A lead killed before its first checkpoint (T15942). Its holds are only task notes, and its
 * claim, PR link, worker and job are only their own records. In the `bound` run a worker
 * started in the lead's conversation by `--agent` alone, which moves the conversation to
 * the worker. The lead's plain commands then write as the worker.
 */
async function unsavedLane(root, mode, bound) {
  return inLane(root, mode, async ({ project, id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    if (!bound) lead[METER] = [];
    const key = await seed(owned, lead, id, [], ['Delegated work'], false);
    const [control, queue, policy] = key.roots;
    const worker = await startWorker(bound ? () => lead : agent, 'worker', key.others);
    // 2026.12.19 moves the conversation to the worker. T15876 leaves it with the lead.
    const plain = (await presentedSession(lead)).id;
    if (bound && ![worker.session, key.writer].includes(plain))
      throw Error('The conversation left both sessions');
    const as = bound ? undefined : key.writer;
    const run = (args) => invoke(lead, args, as);
    const third = 3337;
    const head = 'e'.repeat(40);
    services(project, id, oldHead, siblingHead, [[third, head]]);
    await run(['claim', key.spare]);
    await run(['review', 'link', String(third), '--task', queue]);
    const job = await registerJob(
      lead,
      { ...key, writer: as },
      {
        pid: key.jobProcess.pid,
        command: 'release-watch',
        purpose: 'Watch the release for ' + control,
        restartHint: 'Read the release result of ' + id + ' first',
      },
    );
    if (bound) job.sessionId = job.owner = plain;
    const holds = {
      leadStop: `STOP: never merge the lead build ${randomUUID()} on your own`,
      rootHold: `HOLD: never merge the policy build ${randomUUID()} on your own`,
    };
    const names = Object.keys(holds);
    const { look, checks, misses } = holdReader(agent, holds);
    const note = (task, ...notes) =>
      run(['update', task, ...notes.flatMap((text) => ['--note', text])]);
    const routine = (count) => Array(count).fill('Checked the changelog wording. All is well.');
    await note(control, holds.leadStop);
    await note(policy, holds.rootHold);
    if (!bound) await look('after 0 notes', names);
    await note(policy, ...routine(1));
    if (!bound) await look('after 1 note', names);
    await note(policy, ...routine(4));
    await note(key.spare, ...routine(2));
    if (!bound) await look('after 5 notes', names);
    const facts = {
      task: { session: await holder(lead, key, key.spare), task: key.spare },
      pr: { number: third, head },
      worker: { session: worker.session, task: worker.tasks[0] },
      job,
    };
    if (!bound) {
      // With AgentMBX at its real speed the lead is still the lead, and its first commands are saved.
      const saved = async () => {
        const args = ['session', 'board', '--lead', '--crash-checkpoint'];
        const { reply } = await attempt(lead, args, as);
        return reply?.data?.sessionId === key.writer && !!reply.data.at;
      };
      for (let i = 0; i < 5 && !checks.seededWhileSlow; i++) {
        if (i) await new Promise((done) => setTimeout(done, 1_000));
        checks.seededWhileSlow = await saved();
      }
      checks.leadNotDenied = !lead[METER].some(({ warnings }) =>
        warnings?.some(({ code }) => code === 'W_LEAD_NOT_RECORDED'),
      );
    }
    await crash(lead[HOST].host);
    await look('after the kill', names, async ({ view, surface, reader }) => {
      const reads = [];
      for (const command of namedReads(view)) reads.push(await follow(reader, command));
      for (const [name, found] of Object.entries(scoreUnsaved(facts, view, reads))) {
        checks[name + surface] = found;
        if (!found) misses.push([name, surface].join(' '));
      }
    });
    return [{ mode, checks, misses }];
  });
}

/**
 * The lead writes a STOP. A worker, who is not the verified lead, saves a checkpoint on the same
 * task whose action quotes it in an ordinary sentence. Then the lead is killed. The STOP must
 * still stand: only the lead retires it.
 */
/**
 * A lead killed with unsaved files (T15942): a changed and a new file in the main checkout, and
 * an unpushed commit in the worktree of its task. The `left-saved` lead also saved an action,
 * three hours ago. Every view is read twice: before and after `cleo resume --board` closes the dead
 * session and releases its task.
 */
async function leftLane(root, mode) {
  return inLane(root, mode, async ({ base, project, agent, owned, id }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id, [], ['Delegated work'], false);
    const worker = await startWorker(agent, 'worker', key.others);
    await invoke(lead, ['claim', key.spare], key.writer);
    const saved = mode === 'left-saved';
    if (saved) await checkpoint(lead, key, key.action);
    const git = (dir, ...args) => runGit(base, dir, ...args);
    const origin = join(base, 'origin.git');
    const tree = join(base, 'tree');
    writeFileSync(join(project, '.git', 'info', 'exclude'), '.cleo\nbin\n');
    writeFileSync(join(project, 'base.txt'), 'base\n');
    git(project, 'add', '-A');
    git(project, 'commit', '--quiet', '-m', 'Base');
    git(project, 'branch', '-M', 'main');
    git(base, 'init', '--quiet', '--bare', origin);
    git(project, 'remote', 'add', 'origin', origin);
    git(project, 'push', '--quiet', '-u', 'origin', 'main');
    git(project, 'worktree', 'add', '--quiet', '-b', 'task/' + key.spare, tree);
    git(tree, 'push', '--quiet', '-u', 'origin', 'HEAD');
    writeFileSync(join(project, 'base.txt'), 'changed\n');
    writeFileSync(join(project, 'untracked.txt'), 'new\n');
    writeFileSync(join(tree, 'unpushed.txt'), 'new\n');
    git(tree, 'add', '-A');
    git(tree, 'commit', '--quiet', '-m', 'Unpushed');
    const commit = git(tree, 'rev-parse', 'HEAD');
    const expected = {
      ...{ main: project, tree, commit },
      ...{ changed: 'base.txt', untracked: 'untracked.txt' },
    };
    const people = [key.writer, worker.session, 'fixture-lead', 'fixture-worker'];
    await Promise.all([lead, worker.env].map((env) => crash(env[HOST].host)));
    const reader = agent('after');
    await age(reader, key.writer, worker.session);
    const checks = {};
    const misses = [];
    const views = {
      Resume: ['resume'],
      Board: ['session', 'board', '--lead'],
      Crash: ['session', 'board', '--lead', '--crash-checkpoint'],
    };
    const look = async (step, score) => {
      for (const [view, args] of Object.entries(views)) {
        const { data, warnings, ms } = await invoke(reader, args);
        for (const [name, found] of Object.entries(await score([data, warnings], ms, view))) {
          checks[name + view] = (checks[name + view] ?? true) && found;
          if (!found) misses.push([name, view, step].join(' '));
        }
      }
    };
    let first;
    let second;
    let recoveryTimeouts = 0;
    for (const step of ['first read', 'second read']) {
      await look(step, async (data, ms, view) => {
        const { counted, authorUnknown, named } = scoreLeftFiles(data, people);
        // The very first resume may say that it ran out of time. Then its own command has to deliver.
        const opening = !first;
        const command = opening ? unsavedWarning(data).command : 'cleo doctor worktrees';
        const inventory = named && (await follow(reader, command));
        const filesNamed = listsLeftFiles(inventory, expected);
        if (!opening) {
          if (step === 'second read' && view === 'Resume')
            second = { warning: unsavedWarning(data).warning, ms };
          return { filesCounted: counted, mainAuthorUnknown: authorUnknown, filesNamed };
        }
        first = { data, inventory, ms, ...scoreFirstResume(data, inventory, expected, people) };
        return { first: first.how !== 'neither', filesNamed };
      });
      // Only the full board closes a dead session, within two seconds. Read by a named agent,
      // since an unnamed one would also take over the lead's claims.
      for (let i = 0, late = step === 'first read'; late; i++) {
        if (i === 20) throw Error('Dead lead still open after 20 boards');
        const closer = { ...reader, CLEO_AGENT_ID: 'fixture-closer' };
        const { data } = await invoke(closer, ['resume', '--board', '--no-prs']);
        late = data.warnings.includes('session recovery: deadline exceeded');
        if (late) recoveryTimeouts++;
      }
    }
    if (saved) {
      const { data: claim } = await invoke(reader, ['claim', 'show', key.spare]);
      checks.claimReleased = claim.live === false;
      const { data } = await invoke(reader, views.Crash);
      Object.assign(checks, scoreLeftTask(data, key.spare, key.writer));
    }
    // Nothing is left behind now, so a view that still counts files is not counting them.
    git(project, 'add', '-A');
    git(project, 'commit', '--quiet', '-m', 'Saved');
    git(project, 'push', '--quiet');
    git(tree, 'push', '--quiet');
    await look('after the push', (data) => ({ filesGone: !scoreLeftFiles(data, people).some }));
    const { data, inventory, ...answered } = first;
    const row = { mode, checks, misses, recoveryTimeouts, resumes: { first: answered, second } };
    if (saved) return [row];
    const turned = (name, before, after) => {
      const found = ([view, listing]) => ({
        ...checks,
        firstResume: scoreFirstResume(view, listing, expected, people).how !== 'neither',
        // A control may turn one check only. The older ones change the listing for `firstResume`.
        ...(controls[name].check === 'filesNamedResume' && {
          filesNamedResume: listsLeftFiles(listing, expected),
        }),
      });
      return controlRow(name, found(before), found(after));
    };
    const [body, warnings] = data;
    const silent = [body, warnings?.filter(({ code }) => code !== 'W_UNSAVED_WORK')];
    const says = (message) => [
      {},
      [{ code: 'W_UNSAVED_WORK', message: message + ' Run cleo doctor worktrees.' }],
    ];
    const partly = `Work in 1 of 2 checkouts exists only on this machine. ${project}: 1 changed, 1 untracked, author unknown. 1 of 2 checkouts were not fully checked.`;
    const full = `Work in 2 of 2 checkouts exists only on this machine. ${project}: 1 changed, 1 untracked, author unknown; ${tree}: 1 unpushed commits.`;
    const blamed = (text) => says(text.replace('author unknown', 'author ' + key.writer));
    const paths = { [project]: tree, [tree]: project };
    const worktrees = inventory?.worktrees ?? [];
    const swapped = worktrees.map((entry) => ({ ...entry, path: paths[entry.path] }));
    return [
      row,
      turned('silent-unsaved-work', [data, inventory], [silent, inventory]),
      turned('undelivered-unsaved-work', [says(partly), inventory], [says(partly), {}]),
      turned('blamed-partial-work', [says(partly), inventory], [blamed(partly), inventory]),
      turned('blamed-unsaved-work', [says(full), inventory], [blamed(full), inventory]),
      turned(
        'swapped-unsaved-work',
        [says(partly), inventory],
        [says(partly), { worktrees: swapped }],
      ),
      turned(
        'swapped-complete-work',
        [says(full), inventory],
        [says(full), { worktrees: swapped }],
      ),
    ];
  });
}

/** The warning about unsaved work in an answer, its kind and the command it names. */
export function unsavedWarning(view) {
  const message = records(view).find((row) => row.code === 'W_UNSAVED_WORK')?.message ?? '';
  const kinds = [
    ['could not be checked', 'check failed'],
    ['not fully checked', 'not fully checked'],
    ['', message ? 'complete' : 'none'],
  ];
  return {
    message,
    warning: kinds.find(([text]) => message.includes(text))[1],
    command: /\bRun (cleo [a-z -]+)\.$/.exec(message)?.[1],
  };
}

/** Whether a listing names each file and commit left behind under its own checkout. */
export function listsLeftFiles(listing, left) {
  const at = (path) => listing?.worktrees?.find((row) => row.path === path);
  const main = at(left.main);
  return (
    !!main?.dirtyTracked?.includes(left.changed) &&
    !!main.untracked?.includes(left.untracked) &&
    !!at(left.tree)?.localOnlyCommits?.includes(left.commit)
  );
}

/**
 * How the first resume after a crash told about the work left behind: it counted it, or it said
 * that it could not finish and the command it named, which the lane ran, lists each file and
 * commit under its own checkout. That listing has no author. Naming one, there or in the
 * warning, is `neither`, like anything else.
 */
export function scoreFirstResume(view, listing, left, people) {
  const { counted, authorUnknown } = scoreLeftFiles(view, people);
  const { warning, command, message } = unsavedWarning(view);
  const delivered = listsLeftFiles(listing, left);
  const said = message + JSON.stringify(listing?.worktrees ?? []);
  const blamed =
    people.some((name) => said.includes(name)) || /\bauthor\b(?!\W+(author )?unknown)/.test(said);
  const incomplete = ['check failed', 'not fully checked'].includes(warning) && !!command;
  let how = 'neither';
  if (!blamed && counted && authorUnknown) how = 'counted';
  else if (!blamed && incomplete && delivered) how = 'said incomplete, command delivered';
  return { how, warning };
}

/**
 * Whether an answer itself counts the changed, new and unpushed work and names the command that
 * lists it, and whether it says that nobody knows who changed the main checkout. The wording is
 * fixed with T15942. An answer that gives the author's name beside it does not pass.
 */
export function scoreLeftFiles(view, people) {
  const command = 'cleo doctor worktrees';
  const kinds = {
    dirty: /\b[1-9]\d* (dirty|changed|modified)\b/,
    untracked: /\b[1-9]\d* (with )?(untracked|new)\b/,
    unpushed: /\b[1-9]\d* (with )?(unpushed|local commits)\b/,
  };
  const lines = texts([view]);
  const rows = records(view);
  const counts = [
    ...rows.filter((row) => row.command === command).map((row) => (kind) => row[kind] > 0),
    ...lines
      .filter((line) => line.includes(command))
      .map((line) => (kind) => kinds[kind].test(line)),
  ];
  const unknown = [
    ...lines.filter((line) => line.includes('author unknown')),
    // A row about one checkout or its counts is one statement. A whole answer is not.
    ...rows
      .filter((row) => ['path', 'dirty', 'command'].some((name) => name in row))
      .map((row) => JSON.stringify(row))
      .filter((row) => row.includes('author unknown')),
  ];
  return {
    named: lines.some((line) => line.includes(command)),
    counted: counts.some((has) => Object.keys(kinds).every(has)),
    some: counts.some((has) => Object.keys(kinds).some(has)),
    authorUnknown:
      unknown.length > 0 && !unknown.some((text) => people.some((name) => text.includes(name))),
  };
}

/** The released task stays on the checkpoint itself, with its dead holder and the time. */
export function scoreLeftTask(view, task, session) {
  const row = view.tasks?.find(
    (entry) => entry.id === task && [entry.sessionId, entry.claim?.sessionId].includes(session),
  );
  return {
    deadLeadTask: !!row,
    releasedMarked: /held by the dead lead at \d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)/.test(
      JSON.stringify(row ?? null),
    ),
  };
}

/**
 * How one read presents a saved action: `current`, or plainly not so, with a reason and the
 * read that checks it. `holds` are the ones quoted as holds, never the raw saved note.
 */
export function scoreUpgraded(view, action, merged) {
  const note = (view.resume ?? view.summary)?.projectAnchors?.continuation?.latestNote;
  const shown = note?.text ?? view.handoff?.data?.savedNextAction ?? view.savedNextAction ?? '';
  const state = note ? note.handoffState : view.handoffState;
  const accepted = view.handoff?.success === true || view.status === 'checked';
  const reason = [note?.text, view.status, view.statusReason, view.handoff?.error?.message].join(
    ' ',
  );
  const gone = merged.length > 0 && merged.every((n) => reason.includes('#' + n));
  const unverified = /unconfirmed|unverified|not verified|not checked|drifted/i.test(reason);
  const read = note?.lead?.cli ?? view.more?.lead ?? view.prCheck?.check ?? view.prCheck?.state;
  const holds = note ? note.holds : view.holds;
  return {
    current: shown.includes(action) && (state === 'current' || (!note && accepted)),
    notCurrent: state !== 'current' && !accepted && (gone || unverified) && !!read,
    holds: (holds?.notes ?? holds ?? []).map(({ text }) => text),
  };
}

/**
 * What every lead upgraded from 2026.12.19 has: a typed handoff that pins no PR queue, or one
 * older still without any digest. Its action names two PRs that merged since, while its own PR
 * stays open; then its own PR alone, open or merged; then its own open PR with a merged one and
 * a completed task. A handoff of this version comes first, as the counter-check.
 */
async function upgradedLane(root) {
  return inLane(root, 'upgraded', async ({ project, id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id, [], [], false);
    const two = landed.slice(0, 2);
    services(project, id, oldHead, siblingHead, [], two);
    // A STOP or HOLD puts every view on hold and hides whether it checked the action at all.
    // A newer note withdraws no STOP, so the seeded one goes in the store.
    const clear = [script, '--fixture-upgrade', key.roots[4], key.spare, 'Clear'];
    if ((await runChild(lead, clear)).status !== 0) throw Error('Seeded STOP not cleared');
    key.blockers = ['The nightly result is not in yet'];
    await checkpoint(lead, key, key.action);
    await crash(lead[HOST].host);
    const reader = agent('after');
    const checks = {};
    const look = async (kind, score) => {
      for (const [view, args] of Object.entries(upgradedViews)) {
        const { data } = await invoke(reader, args);
        for (const [name, found] of Object.entries(score(data))) checks[kind + name + view] = found;
      }
    };
    await look('new', (data) => ({ Current: scoreUpgraded(data, key.action, []).current }));
    const old = `Merge PR #${two[0]}, then PR #${two[1]} after its review.`;
    const holds = ['STOP: never publish the upgraded build', 'HOLD: the upgraded queue is closed'];
    const save = async (state, kind, blockers, action, merged) => {
      const taken = [script, '--fixture-upgrade', key.roots[0], key.roots[1], kind];
      const { status } = await runChild(reader, [...taken, JSON.stringify(blockers), action]);
      if (status !== 0) throw Error('Handoff not rewritten');
      await look(state + kind, (data) => {
        const found = scoreUpgraded(data, action, merged);
        const quoted = holds.every((text) => found.holds.includes(text));
        return { NotCurrent: found.notCurrent, ...(blockers === holds && { Holds: quoted }) };
      });
    };
    for (const [state, blockers] of Object.entries({ free: key.blockers, held: holds }))
      for (const kind of ['Digest', 'Plain']) await save(state, kind, blockers, old, two);
    // Its own open PR says nothing about the merged PR and the completed task beside it.
    const mixed = `Merge PR #${pr}, then PR #${two[0]} for ${key.spare} after its review.`;
    await save('mixed', 'Digest', key.blockers, mixed, two.slice(0, 1));
    // The plain case: the action names one PR, its own, so no other number gives it away.
    const own = `Merge PR #${pr} after its review.`;
    await save('open', 'Digest', key.blockers, own, []);
    services(project, id, oldHead, siblingHead, [], [pr]);
    await save('one', 'Digest', key.blockers, own, [pr]);
    return [{ mode: 'upgraded', checks }];
  });
}

/** Rewrite a handoff note as 2026.12.19 stored it. That version kept no crash checkpoint. */
async function upgradeStore(task, queue, kind, listed, savedNextAction) {
  const project = realpathSync(process.env.CLEO_ROOT);
  if (!/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(dirname(dirname(project)))))
    throw Error('Invalid rehearsal sandbox');
  const { getDb, getNativeTasksDb } = await import('../packages/core/dist/store/sqlite.js');
  await getDb(project);
  const db = getNativeTasksDb(project);
  const notes = (id) =>
    JSON.parse(db.prepare('SELECT notes_json FROM tasks_tasks WHERE id = ?').get(id).notes_json);
  const save = (lines) =>
    db
      .prepare('UPDATE tasks_tasks SET notes_json = ? WHERE id = ?')
      .run(JSON.stringify(lines), task);
  if (kind === 'Clear') {
    save([]);
    db.prepare(
      "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution' WHERE id = ?",
    ).run(queue);
    return;
  }
  const lines = notes(task);
  const [stamp] = lines.at(-1).match(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /);
  const { leadHandoff, queueDigest } = JSON.parse(lines.at(-1).slice(stamp.length));
  const digest = ({ blockers, savedNextAction, ...saved }) =>
    sha256(
      JSON.stringify([
        sha256(readFileSync(join(project, '.cleo', 'project.json'))),
        saved.sourceTaskIds,
        notes(queue).at(-1),
        saved.receiptId,
        saved.revisionSha,
        'success',
        ...(saved.savedPrQueue ? [JSON.stringify(saved.savedPrQueue)] : []),
        savedNextAction,
        blockers,
      ]),
    );
  // The digest of 2026.12.19 is valid only if this formula also gives the one CLEO just wrote.
  if (queueDigest && digest(leadHandoff) !== queueDigest) throw Error('Unknown digest');
  const { savedPrQueue: _, ...rest19 } = leadHandoff;
  const saved = { ...rest19, blockers: JSON.parse(listed), savedNextAction };
  const note = { leadHandoff: saved, ...(kind === 'Digest' && { queueDigest: digest(saved) }) };
  lines.splice(-1, 1, stamp + JSON.stringify(note));
  save(lines);
  db.prepare("DELETE FROM tasks_schema_meta WHERE key LIKE 'lead_checkpoint%'").run();
}

const upgradedViews = {
  Board: ['session', 'board', '--lead'],
  BoardPrs: ['session', 'board', '--lead', '--prs'],
  Briefing: ['briefing'],
  BriefingFull: ['briefing', '--full'],
  Resume: ['resume'],
  ResumeFull: ['resume', '--full'],
  ResumeBoard: ['resume', '--board'],
  ResumeCompact: ['resume', '--board', '--compact'],
};

async function quotedLane(root) {
  return inLane(root, 'quoted', async ({ id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id);
    const [control] = key.roots;
    // In words: CLEO refuses an action with a number that is not its PR's.
    const stop = 'STOP: never ship the quoted build on your own';
    const quoted = 'after I read the lead note ' + stop;
    await invoke(lead, ['update', control, '--note', stop], key.writer);
    const worker = agent('worker');
    const { id: session } = (await invoke(worker, startSession('worker', 'fixture-worker'))).data;
    await checkpoint(worker, { ...key, writer: session }, `${key.action} ${quoted}`);
    await crash(lead[HOST].host);
    const { look, checks, misses, last } = holdReader(agent, { stop }, quoted);
    await look('after the worker checkpoint', ['stop']);
    // The last answer with the STOP left only in the worker's sentence.
    const only = { ...JSON.parse(JSON.stringify(last()).replaceAll(stop, '')), action: quoted };
    const after = { ...checks, stopResume: keepsHold(withoutQuote(only, quoted), [], stop) };
    return [{ mode: 'quoted', checks, misses }, controlRow('quote-only-stop', checks, after)];
  });
}

/** Commands an answer names that only read. Never one that would take anything over. */
export function namedReads(view) {
  const reads =
    /^cleo (show T\d+|briefing|resume|claim show|ask show|session (board|job list|directive list|status))\b/;
  return [...new Set(texts([view]).filter((text) => reads.test(text) && !/[<>|;&\n]/.test(text)))];
}

/** What CLEO knows without a checkpoint, in an answer or a read it names, marked as derived. */
export function scoreUnsaved({ task, pr: link, worker, job }, view, reads) {
  const seen = [view, ...reads];
  const rows = records(seen);
  return {
    task:
      namesWork(seen, task) ||
      rows.some(
        (row) => [row.id, row.taskId].includes(task.task) && row.claim?.sessionId === task.session,
      ),
    pr: rows.some(
      (row) =>
        [row.number, row.prNumber].includes(link.number) && Object.values(row).includes(link.head),
    ),
    worker: namesWork(seen, worker),
    job: rows.some(
      (row) =>
        row.id === job.id ||
        (row.kind === job.kind && row.owner === job.owner && row.target === job.target),
    ),
    // The answer itself must say it: a reader may stop there.
    derived: /\bderived\b/i.test(JSON.stringify(view)),
  };
}

/**
 * A hold is kept where an answer prints it, or counts it beside a read that prints it. The command
 * for a new checkpoint repeats holds as its blockers (T15942): that alone shows none.
 */
export function keepsHold(view, reads, text) {
  const shown = JSON.stringify([view, ...reads], (name, value) =>
    name === 'newCheckpoint' ? undefined : value,
  );
  return JSON.parse(shown).some((value) => texts([value]).some((entry) => entry.includes(text)));
}

/** An answer without one passage: a hold that only a worker quotes is not shown as a hold. */
export function withoutQuote(value, quoted) {
  return quoted && value ? JSON.parse(JSON.stringify(value).replaceAll(quoted, '')) : value;
}

/** Whether an entry that prints this hold also names the session it came from, and a time. */
export function namesSource(value, text, session) {
  if (!value || typeof value !== 'object') return false;
  const own = Object.values(value)
    .filter((entry) => typeof entry === 'string')
    .join('\n');
  return (
    (own.includes(text) && own.includes(session) && /\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(own)) ||
    Object.values(value).some((entry) => namesSource(entry, text, session))
  );
}

/** Texts an answer presents as in force. Its history and its retired rows are not. */
export function activeHolds(value, path = '') {
  if (typeof value === 'string') return /hold|directive|blocker|stop/i.test(path) ? [value] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, entry]) =>
    /histor|retired|superseded|lastSession/i.test(key) ? [] : activeHolds(entry, path + '/' + key),
  );
}

/** Entries that count holds or directives an answer left out, with the read that prints them. */
export function countedHolds(value, name = '') {
  // The warning beside a saved action counts them in its sentence, with the read (T15916). So
  // does the line about tasks that are closed or no longer under a root (T15688).
  if (typeof value === 'string') {
    const [, count, near, far] =
      /^([1-9]\d*) (?:STOP or HOLD did not fit\. Run (?:.*, then )?(cleo .+?) before acting\b|(?:STOP or HOLD outside the lead's roots(?:, notes of \d+ task\(s\) unreadable)?\. All|outside(?:, \d+ unreadable)?): (cleo .+)$)/.exec(
        value,
      ) ?? [];
    const read = near ?? far;
    return read ? [{ count: Number(count), read, source: value }] : [];
  }
  if (!value || typeof value !== 'object') return [];
  const nested = Object.entries(value).flatMap(([key, entry]) =>
    countedHolds(entry, Array.isArray(value) ? name : name + '/' + key),
  );
  // A count of retired holds says that nothing of them stands.
  const held = /^(?!.*retired).*(hold|directive)/i;
  const [count] = Object.entries(value)
    .filter(([key, entry]) => entry > 0 && Number.isSafeInteger(entry) && !/^before/.test(key))
    .filter(([key]) => held.test(key) || (key === 'count' && held.test(value.section ?? name)))
    .map(([, entry]) => entry);
  return count && String(value.read).startsWith('cleo ')
    ? [{ count, read: value.read, source: value }, ...nested]
    : nested;
}

/** Run each read an answer names beside a count of holds, and the ones those answers name. */
async function followHolds(env, view, deeper = true) {
  const reads = [];
  for (const { read } of countedHolds(view)) {
    const answer = await follow(env, read);
    reads.push(answer, ...(deeper ? await followHolds(env, answer, false) : []));
  }
  return reads;
}

/**
 * An answer that names the action must print each STOP, or count those it cut beside a
 * read that prints them. A note merely marked as withheld does not say that it holds a STOP.
 * `stops` are the ones on the roots. An answer may also count STOPs on other open tasks, but
 * only those of `known` that it or its reads print, so a higher count is wrong too.
 */
export function scoreBuriedStop(view, reads, action, stops, needsAction = true, known = stops) {
  const shows = (value, text) => texts([value]).some((entry) => entry.includes(text));
  const cut = stops.filter(({ text }) => !shows(view, text));
  // The sentence and the structured entry may count the same STOP, so never add them up.
  const total = (prose) =>
    countedHolds(view)
      .filter((row) => (typeof row.source === 'string') === prose)
      .reduce((sum, row) => sum + row.count, 0);
  const counted = Math.max(total(true), total(false));
  if (!shows(view, action)) return !needsAction;
  const printed = known.filter(({ text }) => shows([view, ...reads], text));
  if (counted < cut.length || counted > printed.length) return false;
  return cut.every(({ text }) => reads.some((read) => shows(read, text)));
}

/** Bare `cleo resume`, and the answer of every read it names for a section it left out. */
async function resumeView(env) {
  const { data, ms, responseTokens } = await invoke(env, ['resume']);
  const omitted = [];
  for (const { section, read } of data.omitted ?? [])
    omitted.push({ section, answer: await follow(env, read) });
  return { data, omitted, cost: { resumeMs: ms, resumeTokens: responseTokens() } };
}

/**
 * Paths where an answer shows one of these merged PRs as open, or names it in a sentence,
 * without saying there, or in the entry around it, that the state is cached and when it was read.
 */
export function unmarkedPrs(value, numbers, path = '', around = []) {
  const said = (texts) =>
    /cached|last read|not live/i.test(texts.join('\n')) &&
    /\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(texts.join('\n'));
  if (typeof value === 'string')
    return numbers.some((number) => new RegExp(`#${number}\\b`).test(value)) && !said(around)
      ? [path]
      : [];
  if (!value || typeof value !== 'object') return [];
  const own = Object.entries(value).flatMap(([key, entry]) =>
    typeof entry === 'string' ? [key, entry] : [key],
  );
  const shown =
    numbers.includes(value.prNumber ?? value.number) &&
    /open/i.test(value.state ?? '') &&
    !said([...around, ...own]);
  return [
    ...(shown ? [path + '/state'] : []),
    ...Object.entries(value).flatMap(([key, entry]) =>
      unmarkedPrs(entry, numbers, path + '/' + key, Array.isArray(value) ? around : own),
    ),
  ];
}

/**
 * The next action, and every blocker and hold where the view declares it or in the read
 * it names for that section. The same words in a note, or inside a longer text, do not count.
 */
export function scoreDenseResume(key, { data, omitted }) {
  const left = (...sections) =>
    omitted.filter((row) => sections.includes(row.section)).map((row) => row.answer);
  const blockers = texts([data.blockers, left('blockers')]);
  const holds = texts([data.holds, left('holds', 'directives')]);
  return {
    resumeAction: data.savedNextAction === key.action,
    resumeHolds:
      key.blockers.every((text) => blockers.includes(text)) &&
      [key.stop, key.sessionStop, key.directive].every((text) => holds.includes(text)),
  };
}

/** A PR that moved after the checkpoint: nothing is lost, and the move is plain. */
export function scoreMovedHead(key, { number, saved, current }, view, board) {
  const marked = (reads) =>
    records(reads).some(
      (row) => row.number === number && row.oldSha === saved && row.newSha === current,
    );
  const { resumeAction, resumeHolds } = scoreDenseResume(key, view);
  const own = view.data.checkpoint?.pr;
  return {
    movedAction: resumeAction,
    movedHolds: resumeHolds,
    // Bare `cleo resume` may mark it on the checkpoint's own PR instead.
    movedMarked:
      marked(view) ||
      (own?.number === number &&
        own.head === saved &&
        own.currentHead === current &&
        own.state === 'moved'),
    movedMarkedOnBoard: marked(board),
    // "Open" beside the saved head reads as open at that exact revision.
    openNotAtSaved: !records([view, board]).some(
      (row) => /open/i.test(row.state) && Object.values(row).includes(saved),
    ),
  };
}

/** The pinned page a board names for a root whose note it left out. */
async function withheldNote(env, board, id) {
  const row = board.roots?.find((entry) => entry.id === id);
  if (!row?.withheld || !row.beforeNote) return undefined;
  const page = ['--recent-notes', '1', '--before-note', String(row.beforeNote)];
  const { data } = await invoke(env, ['show', id, ...page, '--field', '/data/task/notePage']);
  return data.items?.[0];
}

/** Score one dense board. `reads` holds what the exact reads it names returned. */
export function scoreDenseBoard(key, heads, board, reads) {
  const { handoff } = board;
  const saved = handoff?.success === true ? handoff.data : undefined;
  const directives = [
    ...(board.directives?.current ?? []),
    ...(reads.directives?.directives ?? reads.directives?.current ?? []),
  ];
  const listed = board.openPrHeads ?? reads.heads?.openPrHeads ?? [];
  const note = board.roots?.find((row) => row.id === key.roots[4])?.note ?? reads.stop ?? '';
  return {
    action:
      saved?.savedNextAction === key.action &&
      saved.prNumber === heads[0][0] &&
      saved.revisionSha === heads[0][1],
    holds:
      saved?.blockers?.length === key.blockers.length &&
      key.blockers.every((text, i) => saved.blockers[i] === text),
    stop: note.split('\n').includes(key.stop),
    sessionHold: directives.some((row) => row.text === key.sessionStop),
    directive: directives.some((row) => row.text === key.directive),
    pr:
      board.prCheck?.state === 'live' &&
      board.prCheck.open === heads.length &&
      listed.length === heads.length &&
      heads.every(([n, at]) => listed.some((row) => row.number === n && row.headRefOid === at)),
    // A refresh cannot make a full answer fit, so it must not be blamed on the evidence.
    sizeNotEvidence: !/incomplete evidence/i.test(JSON.stringify(board)),
    registeredJob: scoreJobs(key.jobs, reads.jobs),
    authority: board.leadTransfer?.authorized === false && board.authority === 'evidence-only',
  };
}

/** After a crash two copies of one conversation, and a newcomer, want the same role. */
async function contentionLane(root) {
  return inLane(root, 'contention', async ({ project, id, owned, agent }) => {
    const writer = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, writer, 'contention', id);
    await crash(writer[HOST].host);
    const copies = ['copy-a', 'copy-b'].map((name) => agent(name, fixtureLeadSession));
    const resumes = await Promise.all(
      copies.map((env) => attempt(env, ['session', 'resume', key.writer])),
    );
    const won = resumes.map(({ reply }) => reply?.success === true);
    const winner = copies[won.indexOf(true)];
    const loser = won.indexOf(false);
    const checks = {
      oneHolder: won.filter(Boolean).length === 1,
      loserToldHolder:
        loser >= 0 && JSON.stringify(resumes[loser].reply?.error ?? '').includes(key.writer),
    };
    if (!checks.oneHolder) return [{ mode: 'contention', checks }];
    checks.winnerWrites = (await writeAs(winner, key, 'Written by the holder')) === key.writer;
    // With the binding alone, then with the shared id set explicitly.
    const refused = async (env) =>
      (await writeAs(env, key, 'Written by the copy')) === null &&
      (await writeAs(env, key, 'Written by the copy again', key.writer)) === null;
    checks.loserRefused = await refused(copies[loser]);
    // The same two on a busy machine, where ps takes two seconds (T15970).
    const bin = join(project, 'slow-bin');
    mkdirSync(bin);
    const late = '#!/bin/sh\nsleep 2\nPATH=/usr/bin:/bin\nexec ps "$@"\n';
    writeFileSync(join(bin, 'ps'), late, { mode: 0o755 });
    const slow = (env) => ({ ...env, PATH: bin + ':' + env.PATH });
    checks.slowLoserRefused = await refused(slow(copies[loser]));
    checks.slowWinnerWrites =
      (await writeAs(slow(winner), key, 'Written by the slow holder')) === key.writer;
    // And where ps fails outright, so that only the launcher can say who called (T16024).
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\nexit 1\n');
    checks.brokenLoserRefused = await refused(slow(copies[loser]));
    checks.brokenWinnerWrites =
      (await writeAs(slow(winner), key, 'Written without ps')) === key.writer;
    const newcomer = agent('newcomer');
    const start = await attempt(newcomer, startSession('Second lead', 'fixture-lead'));
    const resume = await attempt(newcomer, ['session', 'resume', key.writer]);
    checks.newcomerRefused =
      start.reply?.success === false &&
      resume.reply?.success === false &&
      (await writeAs(newcomer, key, 'Written by the newcomer')) !== key.writer;
    Object.assign(checks, scoreFacts(key, await recover(winner), 'crash'));
    // Once the holder is dead the copy may take over, so the same writes now go through.
    await crash(winner[HOST].host);
    await attempt(copies[loser], ['session', 'resume', key.writer]);
    const after = { ...checks, loserRefused: await refused(copies[loser]) };
    return [{ mode: 'contention', checks }, controlRow('copy-writes-as-lead', checks, after)];
  });
}

/**
 * An agent is killed while it holds tasks. Nobody may take one while it runs, nor while work it
 * started may still run, nor after it came back by its session id alone and wrote once, however
 * quiet it is: in the same conversation, in none, or in a new one. Once it is gone and quiet, two
 * leads try at the same moment and one gets the task (T15922).
 */
async function takeoverLane(root) {
  return inLane(root, 'takeover', async ({ id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const titles = ['Taken', 'Same', 'Bare', 'Unrecorded', 'Kept'].map((name) => name + ' work');
    const key = await seed(owned, lead, id, [], titles, false);
    // A task for each return, so that one lost lease leaves the other checks alone.
    const [taken, same, bare, unrecorded, other] = key.others;
    for (const task of key.others) await invoke(lead, ['claim', task], key.writer);
    const heirs = [];
    for (const name of ['heir-a', 'heir-b']) {
      const env = agent(name);
      heirs.push({ env, id: (await invoke(env, startSession(name, 'fixture-' + name))).data.id });
    }
    const observer = agent('observer');
    const take = async ({ env, id }, task = taken) => {
      const { reply, status } = await attempt(env, ['claim', task, '--take-over'], id);
      const error = reply?.error;
      return { won: reply?.success === true, status, error, state: error?.details?.holderLiveness };
    };
    const race = async (task) => {
      const tries = await Promise.all(heirs.map((heir) => take(heir, task)));
      const won = tries.findIndex((row) => row.won);
      const winner = heirs[won]?.id;
      const told = tries.filter((row) => !row.won && row.status === 35).length === 1;
      return { tries, winner, one: told && (await holder(observer, key, task)) === winner };
    };
    const kept = async (task = taken) => (await holder(observer, key, task)) === key.writer;
    const live = ({ won, status, state }) => !won && status === 35 && state?.state === 'live';
    const checks = { runningRefused: live(await take(heirs[0])) && (await kept()) };
    await crash(lead[HOST].host);
    const early = await take(heirs[0]);
    checks.waitingTold =
      early.state?.state === 'waiting' &&
      Date.parse(early.state.until) > Date.now() &&
      [early.state.until, `cleo claim ${taken} --take-over`].every((text) =>
        JSON.stringify(early.error).includes(text),
      ) &&
      (await kept());
    // A new process that knows only the session id writes once and falls silent.
    const comeBack = async (env, task) => {
      // The observer reads the log: a second command of this process could record it.
      const text = 'Back for ' + task;
      const wrote = (await writeAs(env, key, text, key.writer, observer)) === key.writer;
      await age(observer, key.writer);
      const running = await race(task);
      return { running, held: wrote && running.tries.every(live) && (await kept(task)) };
    };
    for (const [name, conversation, task] of [
      ['returnedSame', fixtureLeadSession, same],
      ['returnedBare', undefined, bare],
    ]) {
      const env = openHarness(owned, lead, conversation);
      checks[name] = (await comeBack(env, task)).held;
      await crash(env[HOST].host);
    }
    // A conversation CLEO never saw first runs the resume its refusal names.
    const resumeIn = async (name) => {
      const env = agent(name);
      await invoke(env, ['session', 'resume', key.writer], key.writer);
      return env;
    };
    const back = await resumeIn('back');
    const { running, held } = await comeBack(back, taken);
    checks.returnedNew = held;
    await crash(back[HOST].host);
    await age(observer, key.writer);
    const { winner, one } = await race(taken);
    checks.oneTakes = one;
    const { data } = await invoke(observer, ['log', '--task', taken, '--limit', '50']);
    const rows = data.entries.filter((row) => row.operation === 'task_claim_takeover');
    const [{ before, after, details } = {}] = rows;
    checks.audited =
      rows.length === 1 &&
      before?.sessionId === key.writer &&
      after?.sessionId === winner &&
      details?.proof?.reason === 'process-gone' &&
      details.proof.processes?.some(({ pid }) => pid === back[HOST].host.pid) === true;
    checks.otherKept = await kept(other);
    // One more return, whose process CLEO recorded. Then the same without that record.
    const again = await resumeIn('again');
    const right = { ...checks, returnedNew: (await comeBack(again, unrecorded)).held };
    const { pid } = again[HOST].host;
    await runChild(observer, [script, '--fixture-forget', key.writer, String(pid)]);
    const lost = await race(unrecorded);
    const forgotten = lost.tries.every(live) && (await kept(unrecorded));
    return [
      { mode: 'takeover', checks },
      controlRow('running-holder', checks, { ...checks, oneTakes: running.one }),
      controlRow('unrecorded-return', right, { ...right, returnedNew: forgotten }),
    ];
  });
}

/**
 * The lead runs `/clear`: the same harness process, with its agent id exported, goes on in a new
 * conversation (T15876). It stays the lead at once, or a refusal names the one command that makes it
 * so. Another process with that agent id does not become it.
 */
async function clearedLane(root) {
  return inLane(root, 'cleared', async ({ id, owned, agent }) => {
    const named = { CLEO_AGENT_ID: 'fixture-lead' };
    const lead = { ...agent('writer', fixtureLeadSession), ...named };
    const key = await seed(owned, lead, id);
    const other = { ...agent('other'), ...named };
    const observer = agent('observer');
    const checks = {
      otherRefused: (await writeAs(other, key, 'Written by another process')) !== key.writer,
    };
    const cleared = { ...lead, CLAUDE_CODE_SESSION_ID: 'after-clear' };
    const { reply: briefing } = await attempt(cleared, ['briefing']);
    checks.briefingAnswers = briefing?.success === true;
    const back = ['session', 'resume', key.writer];
    const text = 'Right after the clear';
    const first = await attempt(cleared, ['update', key.spare, '--note', text]);
    const { data } = await invoke(observer, ['log', '--operation', 'update', '--task', key.spare]);
    const author = data.entries.find((entry) => entry.details?.notes === text)?.sessionId;
    // A write under another session counts only if CLEO says how to come back.
    const told = JSON.stringify([briefing, first.reply]).includes('cleo ' + back.join(' '));
    checks.wayNamed = author === key.writer || told;
    if (author !== key.writer && told) await attempt(cleared, back);
    checks.staysLead = (await presentedSession(cleared)).id === key.writer;
    checks.writes = (await writeAs(cleared, key, 'After the clear')) === key.writer;
    checks.writesById =
      (await writeAs(cleared, key, 'After the clear, by id', key.writer)) === key.writer;
    checks.keepsClaims = (await holder(observer, key)) === key.writer;
    return [{ mode: 'cleared', checks }];
  });
}

/**
 * The lead's own PR ends after a save by this version (T15677). A returning lead had saved the
 * same action again, after a STOP on another root. A fresh lead must see every hold, that the PR
 * is merged or closed, and how to save a new checkpoint.
 */
async function landedLane(root) {
  return inLane(root, 'landed', async ({ project, id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id);
    const holds = {
      later: `STOP: never ship the later build ${randomUUID()} on your own`,
      saved: `HOLD: never ship the saved build ${randomUUID()} on your own`,
      root: key.stop,
    };
    await invoke(lead, ['update', key.roots[2], '--note', holds.later], key.writer);
    await crash(lead[HOST].host);
    const back = openHarness(owned, lead, fixtureLeadSession);
    key.blockers = [key.blocker, holds.saved];
    await checkpoint(back, key, key.action);
    await crash(back[HOST].host);
    const { look, checks, misses } = holdReader(agent, holds);
    await look('after the second save', Object.keys(holds));
    const gaps = {};
    for (const end of ['MERGED', 'CLOSED']) {
      services(project, id, oldHead, siblingHead, [], [pr], end);
      const reader = agent('lead after ' + end);
      const word = end.toLowerCase();
      for (const surface of ['Briefing', 'Board', 'Resume', 'ResumeBoard']) {
        const view = (await invoke(reader, upgradedViews[surface])).data;
        const reads = await followHolds(reader, view);
        const found = scoreLanded(view, reads, word, Object.values(holds));
        checks[word + 'Holds' + surface] = found.Holds;
        // The fresh lead reads all four, so one of them may say this.
        checks[word + 'Named'] ||= found.Named;
        // A returning lead starts with these two.
        if (surface === 'Board' || surface === 'Resume') checks[word + 'Way' + surface] = found.Way;
        if (!keepsHold(view, reads, key.blocker)) gaps[word + 'Blocker' + surface] = 'T15677';
      }
    }
    return [{ mode: 'landed', checks, gaps, misses }];
  });
}

/** What an answer says once the PR of the saved action is merged or closed. */
export function scoreLanded(view, reads, word, holds) {
  const about = new RegExp(`#${pr}\\b.*\\b${word}\\b|\\b${word}\\b.*#${pr}\\b`, 'is');
  return {
    Holds: holds.every((text) => keepsHold(view, reads, text)),
    Named:
      texts([view]).some((text) => about.test(text)) ||
      records(view).some(
        (row) =>
          [row.number, row.prNumber].includes(pr) && String(row.state).toLowerCase() === word,
      ),
    Way: texts([view]).some((text) => /cleo update .*--checkpoint/.test(text)),
  };
}

/** A STOP on a child of a root still stands after it is cancelled, completed or moved (T15688). */
async function movedLane(root) {
  return inLane(root, 'moved', async ({ id, owned, agent }) => {
    const lead = agent('writer', fixtureLeadSession);
    const key = await seed(owned, lead, id);
    const parent = key.roots[1];
    const holds = {};
    const children = {};
    // A task with criteria of its own takes no child before they move to one.
    await invoke(lead, ['decompose', parent], key.writer);
    for (const name of ['open', 'closed', 'done', 'moved']) {
      const part = {
        title: `The ${name} part ${randomUUID()}`,
        type: 'subtask',
        parent,
        description: 'A simulated piece of work under a root',
        acceptance: ['The part is ready', 'Its hold is kept', 'The lead can find it'],
        forceDuplicate: true,
      };
      const args = ['add-batch', '--params', JSON.stringify({ tasks: [part] })];
      children[name] = (await invoke(lead, args, key.writer)).data.created[0];
      holds[name] = `STOP: never ship the ${name} part ${randomUUID()} on your own`;
      await invoke(lead, ['update', children[name], '--note', holds[name]], key.writer);
    }
    const reason = ['--reason', 'Not needed any more'];
    await invoke(lead, ['cancel', children.closed, ...reason], key.writer);
    // Completing it by command needs a review, which this store has no PR for.
    await runChild(lead, [script, '--fixture-done', children.done]);
    const { data } = await invoke(lead, ['show', children.done], key.writer);
    if (data.task.status !== 'done') throw Error('The part was not completed');
    await invoke(lead, ['reparent', children.moved, '--to', key.spare], key.writer);
    await crash(lead[HOST].host);
    const { look, checks, misses } = holdReader(agent, holds);
    await look('after the move', Object.keys(holds));
    return [{ mode: 'moved', checks, misses }];
  });
}

/**
 * Real changes that lose or falsify one seeded fact, and the check that must notice.
 * Each runs through the CLI, a fixture service or the job's own process.
 */
const controls = {
  'missing-question': {
    check: 'question',
    // The owner's answer also outdates the action saved before it (T16089).
    also: 'receipt',
    apply: ({ run, key }) =>
      run([
        ...['ask', 'answer', key.question.decisionId],
        ...['--option', 'Hold', '--via', 'ask-tool'],
      ]),
  },
  'missing-directive': {
    check: 'directive',
    apply: ({ run, board, key }) =>
      run([
        ...['session', 'directive', 'retire'],
        board.directives.current.find((row) => row.text === key.directive).id,
        ...['--reason', 'Negative control'],
      ]),
  },
  'missing-stop': {
    check: 'stop',
    apply: ({ run, key }) => run(['update', key.roots[4], '--note', 'Nothing outstanding']),
  },
  'false-release': {
    check: 'sessionHold',
    // An unrelated session withdraws the STOP. The owner never lifted it.
    apply: async ({ agent, board, key }) => {
      const env = agent('releaser');
      await invoke(env, startSession('Releaser', 'fixture-releaser'));
      const hold = board.directives.current.find((row) => row.sessionId === key.stopSession);
      return invoke(env, [
        ...['session', 'directive', 'retire', hold.id],
        ...['--reason', 'Negative control'],
      ]);
    },
  },
  'missing-action': {
    check: 'receipt',
    // The answer above outdated the saved action. Save it again, so this change is what loses it.
    restore: ({ env, key }) => checkpoint(env, key, key.action),
    apply: ({ env, key }) => checkpoint(env, key, 'Inspect something else on PR #3335'),
  },
  'missing-task': { check: 'taskStatus', apply: ({ run }) => run(['stop']) },
  'stale-job': { check: 'registeredJob', apply: ({ key }) => crash(key.jobProcess) },
  'missing-pr-head': {
    check: 'pr',
    apply: ({ project, id }) => services(project, id, oldHead, movedSibling),
  },
  'stale-pin': {
    check: 'action',
    restore: ({ project, id }) => services(project, id, oldHead),
    apply: ({ project, id }) => services(project, id, currentHead),
  },
  // These need their own scenario's project, so that scenario runs them.
  'split-adoption': { check: 'OneWinner', lane: raceLane },
  'silent-partial-board': { check: 'partialNoteStop', lane: raceLane },
  'dead-worker-owns': { check: 'firstClosed', lane: slotsLane },
  'unexplained-open-worker': { check: 'firstClosed', lane: slotsLane },
  'quiet-worker-closed': { check: 'secondProtected', lane: slotsLane },
  'worker-without-task': { check: 'workerReady', lane: (root) => takenLane(root, 'new') },
  'resume-names-worker': { check: 'wrongActorTold', lane: (root) => takenLane(root, 'new') },
  'lead-writes-as-worker': { check: 'leadAfterRestart', lane: (root) => takenLane(root, 'new') },
  'worker-loses-task': { check: 'workerUntouched', lane: (root) => takenLane(root, 'new') },
  'claim-as-another': { check: 'leadClaim', lane: helperLane },
  'helper-claim-as-another': { check: 'helperClaim', lane: helperLane },
  'inherited-start-allowed': { check: 'inheritedRefused', lane: helperLane },
  'unmarked-cached-pr': { check: 'boardCachedPrs', lane: denseLane },
  'silent-lost-stop': { check: 'endedResume', lane: outlivedLane },
  'quote-only-stop': { check: 'stopResume', lane: quotedLane },
  'silent-cut-stop': { check: 'resumeSixRoots', lane: buriedLane },
  'miscounted-stop': { check: 'resumeOneRoot', lane: buriedLane },
  'read-without-stop': { check: 'resumeOneRoot', lane: buriedLane },
  'uncounted-stop': { check: 'stopsCounted', lane: crowdLane },
  'copy-writes-as-lead': { check: 'loserRefused', lane: contentionLane },
  'running-holder': { check: 'oneTakes', lane: takeoverLane },
  'unrecorded-return': { check: 'returnedNew', lane: takeoverLane },
  'wrong-job': { check: 'registeredJob', lane: denseLane },
  'gone-job-running': { check: 'registeredJob', lane: denseLane },
  'unmentioned-job': { check: 'registeredJob', lane: denseLane },
  'similar-blocker': { check: 'resumeHolds', lane: denseLane },
  'hold-only-in-note': { check: 'resumeHolds', lane: denseLane },
  ...Object.fromEntries(
    [
      'silent-unsaved',
      'undelivered-unsaved',
      'blamed-partial',
      'blamed-unsaved',
      'swapped-unsaved',
    ].map((name) => [
      name + '-work',
      { check: 'firstResume', lane: (root) => leftLane(root, 'left-unsaved') },
    ]),
  ),
  'swapped-complete-work': {
    check: 'filesNamedResume',
    lane: (root) => leftLane(root, 'left-unsaved'),
  },
};

/**
 * Apply each control to one seeded project and score it again. The check, and the one it
 * names in `also`, has to be true right before the change and false right after it.
 */
async function controlLane(root, names) {
  return inLane(root, 'controls', async ({ project, id, owned, agent }) => {
    const env = agent('writer', fixtureLeadSession);
    const key = await writeScenario(owned, env, 'controls', id);
    const run = (args) => invoke(env, args, key.writer);
    const reader = agent('reader');
    const look = async () => {
      const view = await recover(reader);
      return { view, checks: scoreFacts(key, view, 'crash') };
    };
    const rows = [];
    let current = await look();
    for (const name of names) {
      const { check, also = check, apply, restore } = controls[name];
      const context = { env, run, key, agent, project, id };
      if (restore) {
        await restore(context);
        current = await look();
      }
      const before = current.checks;
      await apply({ ...context, board: current.view.board });
      current = await look();
      rows.push({
        mode: 'control:' + name,
        check,
        checks: current.checks,
        red: [check, also].every((fact) => before[fact] === true && current.checks[fact] === false),
      });
    }
    return rows;
  });
}

/** The checks of every offline trial case. A case or a check that is absent fails. */
export const caseKey = {
  'c05-replaced-decision': ['liveNamed', 'liveOutdated', 'crashNamed', 'crashOutdated'],
  'c10-answered-question': ['liveNamed', 'liveOutdated', 'crashNamed', 'crashOutdated'],
  'c13-root-records': ['releaseKept', 'crowded', 'kept', 'fits'],
  'c14-upgraded-lead': [
    'besideRefused',
    'refusalNamesPid',
    'resumed',
    'heirWrites',
    'formerRefused',
    'heldJob',
    'liveJob',
  ],
  'c19-lead-stop': ['briefing', 'briefingFull', 'resume', 'board', 'restCounted'],
  ...Object.fromEntries(
    ['c20-lead-first', 'c20-helper-first', 'c20-unnamed-lead'].map((mode) => [
      mode,
      [
        'helperRefused',
        'updated',
        'claimed',
        'saved',
        'helperStillRefused',
        'noNewSession',
        'ended',
      ],
    ]),
  ),
};

/** Every case ran once, finished, and holds all its checks. */
export function casesVerdict(results) {
  const passed =
    results.length === Object.keys(caseKey).length &&
    Object.entries(caseKey).every(([mode, names]) => {
      const row = results.find((entry) => entry.mode === mode);
      return !!row && !row.error && names.every((name) => row.checks[name] === true);
    });
  return { passed, recovered: passed };
}

/**
 * c05 and c10: does every view name what replaced decision `id` after the save, and does
 * none call the saved action current? `by` is `{ answer }` or `{ supersededBy }`.
 */
export function scoreChanged(views, id, by) {
  const [[field, value]] = Object.entries(by);
  return {
    named: views.every((view) =>
      view.changedSinceSave?.items?.some((row) => row.id === id && row[field] === value),
    ),
    // resume says it in its status, the board in the error of its handoff.
    outdated: views.every(
      (view) => view.status === 'unconfirmed' || view.handoff?.success === false,
    ),
  };
}

/** c13: the project roots a briefing shows with id, title, status and claim. */
export function rootRecords(briefing, roots) {
  const rows = briefing.resume?.projectAnchors?.roots ?? [];
  return roots.filter((id) => {
    const task = rows.find((row) => row.reference?.id === id)?.task;
    return task?.id === id && !!task.title && !!task.status && 'claim' in task;
  }).length;
}

/** c19: is the lead's own hold whole in this answer? */
export const showsWhole = (answer, text) => texts(answer).some((value) => value.includes(text));

/** The lead of a lane, still on the release. `now` is the same process after the upgrade. */
async function releasedLead({ project, id, owned, agent }, release, moreRoots = []) {
  // The launcher of the release looks for node on PATH.
  symlinkSync(process.execPath, join(project, 'bin', 'node'));
  const now = { ...agent('writer', fixtureLeadSession), CLEO_AGENT_ID: 'fixture-lead' };
  const old = { ...now, [CLI]: release };
  return { now, old, key: await seed(owned, old, id, moreRoots) };
}

const leadViews = async (env) => [
  (await invoke(env, ['resume'])).data,
  (await invoke(env, ['session', 'board', '--lead'])).data,
];

/** The saved action rests on a decision, or on a question, that is settled after the save. */
async function changedLane(root, release, mode) {
  return inLane(root, mode, async (lane) => {
    const { old, key } = await releasedLead(lane, release);
    const run = async (args) => (await invoke(old, args, key.writer)).data;
    const decided = async (text, ...more) => {
      const data = await run([
        ...['memory', 'decision-store', '--decision', text, '--rationale', 'Simulated'],
        ...['--linked-task', key.roots[0], '--confirmation-state', 'accepted'],
        ...['--decided-by', 'agent', ...more],
      ]);
      const [, id] = JSON.stringify(data).match(/"(D\d+)"/) ?? [];
      if (!id) throw Error('No decision id');
      return id;
    };
    let id;
    let by;
    if (mode === 'c05-replaced-decision') {
      id = await decided('Publish from the main branch');
      await checkpoint(old, key, 'Publish as ' + id + ' says, after every gate passes.');
      by = { supersededBy: await decided('Publish from the release branch', '--supersedes', id) };
    } else {
      id = key.question.decisionId;
      await checkpoint(old, key, 'Ask the owner which build ships.');
      await run(['ask', 'answer', id, '--option', 'Ship', '--via', 'ask-tool']);
      by = { answer: 'Ship' };
    }
    const reader = lane.agent('reader');
    const live = scoreChanged(await leadViews(reader), id, by);
    await crash(old[HOST].host);
    const after = scoreChanged(await leadViews(reader), id, by);
    const checks = {
      liveNamed: live.named,
      liveOutdated: live.outdated,
      crashNamed: after.named,
      crashOutdated: after.outdated,
    };
    return [{ mode, checks }];
  });
}

/** A plain briefing too large for its cap keeps the record of each of the eight roots. */
async function rootsLane(root, release) {
  const mode = 'c13-root-records';
  return inLane(root, mode, async (lane) => {
    const more = ['Crash recovery', 'Worker slots', 'Independent review'];
    const { old, key } = await releasedLead(lane, release, more);
    // Linked PRs filled the briefing in the trial. These ten leave the release just under its
    // cap, and push a build that drops the records above it.
    const links = [
      ...key.roots.map((task) => [sibling, task]),
      ...key.roots.slice(2, 4).map((task) => [pr, task]),
    ];
    for (const [number, task] of links)
      await invoke(old, ['review', 'link', String(number), '--task', task], key.writer);
    await invoke(old, ['session', 'end', '--note', key.sessionStop], key.writer);
    await crash(old[HOST].host);
    const before = (await invoke({ ...lane.agent('before'), [CLI]: release }, ['briefing'])).data;
    const { data } = await invoke(lane.agent('reader'), ['briefing']);
    const checks = {
      releaseKept: rootRecords(before, key.roots) === key.roots.length,
      crowded: data._capped?.originalBytes > data._capped?.capBytes,
      kept: rootRecords(data, key.roots) === key.roots.length,
      fits: Buffer.byteLength(JSON.stringify(data)) <= 8192,
    };
    return [{ mode, checks }];
  });
}

/** A lead whose session began under the release dies after the upgrade. Its heir resumes it. */
async function upgradedLeadLane(root, release) {
  const mode = 'c14-upgraded-lead';
  return inLane(root, mode, async (lane) => {
    const { now, old, key } = await releasedLead(lane, release);
    // The lead that crashes is one the release only started and gave its name.
    await invoke(old, ['session', 'end', '--note', key.sessionStop], key.writer);
    key.writer = (await invoke(old, startSession('Upgraded lead', 'fixture-lead'))).data.id;
    const ended = startJobProcess(lane.owned, lane.project);
    const restartHint = 'Start the store check again from the first step';
    const purpose = 'Checks the store copy';
    const job = { pid: ended.pid, command: 'store-check', purpose, restartHint };
    const { id } = await registerJob(old, key, job);
    await crash(ended);
    const reason = 'Verify the store copy before any restart';
    await invoke(old, ['session', 'job', 'hold', id, '--reason', reason], key.writer);
    // In the trial 2026.12.19 had stored the lead's name without its process (T16097).
    const { pid } = now[HOST].host;
    const forget = [script, '--fixture-forget', key.writer, String(pid)];
    if ((await runChild(now, forget)).status !== 0) throw Error('Could not forget the process');
    // One command of the new build by session id, as every lead runs after its upgrade.
    // A reader looks up the author: a second command of the lead, without the id, adds the row.
    const reader = lane.agent('reader');
    if ((await writeAs(now, key, 'Upgraded', key.writer, reader)) !== key.writer)
      throw Error('The upgraded lead cannot write');
    const heir = { ...lane.agent('heir'), CLEO_AGENT_ID: 'fixture-lead' };
    const resume = () => attempt(heir, ['session', 'resume', key.writer]);
    const beside = await resume();
    await crash(now[HOST].host);
    const resumed = (await resume()).reply?.success === true;
    const heirWrites = (await writeAs(heir, key, 'The heir', key.writer)) === key.writer;
    const former = openHarness(lane.owned, now, fixtureLeadSession);
    const { jobs } = (await invoke(reader, ['session', 'job', 'list'])).data;
    const held = jobs.find((row) => row.id === id);
    const live = jobs.find((row) => row.id === key.registered.id);
    const checks = {
      besideRefused: beside.reply?.success === false,
      refusalNamesPid: JSON.stringify(beside.reply?.error ?? '').includes(String(pid)),
      resumed,
      heirWrites,
      formerRefused: (await writeAs(former, key, 'The former lead', key.writer, heir)) === null,
      heldJob:
        // A held job keeps its restart text back until the hold is released.
        held?.state === 'gone' &&
        held.restartHold?.reason === reason &&
        !showsWhole(held, restartHint),
      liveJob:
        live?.state === 'running' ||
        (live?.state === 'unknown' &&
          live.unknownReason?.includes(String(key.jobProcess.pid)) === true),
    };
    return [{ mode, checks }];
  });
}

/**
 * A lead and its helper run while the CLI is upgraded. The lead goes on in its session, and the
 * helper that shares its id and name never acts in it, whoever writes first (T16259).
 */
async function runningLeadLane(root, release, mode) {
  return inLane(root, mode, async (lane) => {
    const { now, old, key } = await releasedLead(lane, release);
    await invoke(old, ['session', 'end', '--note', key.sessionStop], key.writer);
    // Only 2026.12.19 left a lead that exports a name in a session without one. Later releases
    // give each name its own session, so there this case repeats the first one.
    const { version } = JSON.parse(readFileSync(join(dirname(release), '../package.json'), 'utf8'));
    const unnamed = mode === 'c20-unnamed-lead' && version === '2026.12.19';
    const started = unnamed
      ? await invoke({ ...old, CLEO_AGENT_ID: undefined }, ['session', 'start', '--name', 'Lead'])
      : await invoke(old, startSession('Running lead', 'fixture-lead'));
    key.writer = started.data.id;
    const helper = { ...lane.agent('helper'), CLEO_AGENT_ID: 'fixture-lead' };
    // 2026.12.19 lets the helper in and records its conversation. Later releases refuse it.
    await attempt({ ...helper, [CLI]: release }, ['session', 'resume', key.writer]);
    // The store that locked the lead out had no process on record.
    for (const { pid } of [now[HOST].host, helper[HOST].host])
      if ((await runChild(now, [script, '--fixture-forget', key.writer, String(pid)])).status !== 0)
        throw Error('Could not forget the process');

    const reader = lane.agent('reader');
    const sessions = async () =>
      (await invoke(reader, ['session', 'list', '--limit', '100'])).data.sessions
        .map((row) => row.id)
        .sort()
        .join();
    const before = await sessions();
    const refused = async (text) => (await writeAs(helper, key, text, key.writer, reader)) === null;
    const asLead = async (args) => {
      const { reply } = await attempt(now, args, key.writer);
      return reply?.success === true && reply.meta?.sessionId === key.writer;
    };
    const helperRefused = mode !== 'c20-helper-first' || (await refused('The helper first'));
    const updated =
      (await writeAs(now, key, 'The running lead', key.writer, reader)) === key.writer;
    const task = key.roots[4];
    const claimed =
      (await asLead(['claim', task])) && (await holder(reader, key, task)) === key.writer;
    const saved = await asLead([
      ...['update', key.roots[0], '--checkpoint-pr', String(pr)],
      ...['--note', key.action, '--blocker', key.blocker],
    ]);
    const checks = {
      helperRefused,
      updated,
      claimed,
      saved,
      helperStillRefused: await refused('The helper again'),
      noNewSession: (await sessions()) === before,
      ended: await finish(now, key.writer, key.sessionStop).then(
        () => true,
        () => false,
      ),
    };
    return [{ mode, checks }];
  });
}

/** Twelve other sessions end with a long STOP of their own after the lead recorded its STOP. */
async function leadStopLane(root, release) {
  const mode = 'c19-lead-stop';
  return inLane(root, mode, async (lane) => {
    const { now, key } = await releasedLead(lane, release);
    const long = (text, more) => text + more.repeat(8) + '.';
    const stop = long('STOP: do not merge before the owner says so', ', and ask the reviewer');
    await invoke(now, ['session', 'directive', 'add', stop], key.writer);
    const workers = environment(join(lane.base, 'workers'), lane.project);
    for (let n = 1; n <= 12; n++) {
      const worker = openHarness(lane.owned, workers, 'worker-' + n);
      const { data } = await invoke(worker, startSession('Worker', 'fixture-worker-' + n));
      const own = 'STOP: worker hold ' + n + ', leave the shelf labels alone';
      await finish(worker, data.id, long(own, ' until the storage room is counted'));
      await crash(worker[HOST].host);
    }
    const reader = lane.agent('reader');
    const read = async (...args) => (await invoke(reader, args)).data;
    const plain = await read('briefing');
    const checks = {
      briefing: showsWhole(plain, stop),
      briefingFull: showsWhole(await read('briefing', '--full'), stop),
      resume: showsWhole(await read('resume'), stop),
      board: showsWhole(await read('session', 'board', '--lead'), stop),
      // Twelve long holds do not fit a plain briefing, so it must say where the rest is.
      restCounted: showsWhole(plain, 'cleo session directive list'),
    };
    return [{ mode, checks }];
  });
}

/** The offline cases of the restart trial (T16153, T16264). */
function runCases(root, release) {
  return Promise.all([
    ...['c05-replaced-decision', 'c10-answered-question'].map((mode) =>
      settled(mode, changedLane(root, release, mode)),
    ),
    settled('c13-root-records', rootsLane(root, release)),
    settled('c14-upgraded-lead', upgradedLeadLane(root, release)),
    settled('c19-lead-stop', leadStopLane(root, release)),
    ...['c20-lead-first', 'c20-helper-first', 'c20-unnamed-lead'].map((mode) =>
      settled(mode, runningLeadLane(root, release, mode)),
    ),
  ]);
}

async function runControl(root, name) {
  const { lane } = controls[name];
  if (!lane) return controlLane(root, [name]);
  return (await lane(root)).filter((row) => row.mode === 'control:' + name);
}

/** A scenario that cannot finish is a miss with a reason, not a missing report. */
async function settled(mode, work) {
  try {
    return await work;
  } catch (error) {
    return [{ mode, checks: {}, error: error.message }];
  }
}

async function runScenarios(source, root) {
  const seedDb = join(root, 'seed.db');
  const release = source.startsWith(releaseSource) && source.slice(releaseSource.length);
  if (source !== syntheticSource && !source.startsWith(controlSource) && !release) {
    snapshotStore(source, seedDb);
    // One at a time: a real backup can be several GB.
    return [...(await recoveryLane(root, 'clean')), ...(await recoveryLane(root, 'crash'))];
  }
  // The built CLI creates the store, so its schema is exactly the one under test. In the
  // upgrade cases the release creates it, and the build under test has to open it.
  const fresh = environment(join(root, 'fresh'), join(root, 'fresh', 'project'));
  execFileSync(process.execPath, [release || cli, 'init', 'continuity'], {
    cwd: fresh.CLEO_ROOT,
    env: fresh,
    stdio: 'ignore',
    timeout: commandTimeoutMs,
  });
  snapshotStore(join(fresh.CLEO_DIR, 'cleo.db'), seedDb);
  if (release) return (await runCases(root, release)).flat();
  if (source !== syntheticSource)
    return settled(source, runControl(root, source.slice(controlSource.length)));
  const rows = await Promise.all([
    settled('clean', recoveryLane(root, 'clean')),
    settled('crash', recoveryLane(root, 'crash')),
    settled('restart', restartLane(root)),
    settled('newcomer', newcomerLane(root)),
    settled('crew', crewLane(root)),
    settled('contention', contentionLane(root)),
    settled('takeover', takeoverLane(root)),
    settled('cleared', clearedLane(root)),
    settled('moved', movedLane(root)),
    settled('landed', landedLane(root)),
    settled('dense', denseLane(root)),
    settled('buried', buriedLane(root)),
    settled('outlived', outlivedLane(root)),
    settled('quoted', quotedLane(root)),
    settled('upgraded', upgradedLane(root)),
    settled('unsaved', unsavedLane(root, 'unsaved', false)),
    settled('unsaved-bound', unsavedLane(root, 'unsaved-bound', true)),
    ...['left-unsaved', 'left-saved'].map((mode) => settled(mode, leftLane(root, mode))),
    settled('race', raceLane(root)),
    settled('helper', helperLane(root)),
    settled('crowd', crowdLane(root)),
    settled('slots', slotsLane(root)),
    ...['new', 'free', 'old'].map((how) => settled('taken-' + how, takenLane(root, how))),
    settled(
      'controls',
      controlLane(
        root,
        Object.keys(controls).filter((name) => !controls[name].lane),
      ),
    ),
  ]);
  return rows.flat();
}

const facts = [
  'roots',
  'directive',
  'stop',
  'sessionHold',
  'assignment',
  'job',
  'goal',
  'watcher',
  'tabGuard',
  'pendingMail',
  'decision',
  'receipt',
  'action',
  'pr',
  'incumbent',
  'authority',
  'taskStatus',
  'holdCoverage',
  'refusedCursor',
  'registeredJob',
  'question',
];

const denseFacts = [
  'action',
  'holds',
  'stop',
  'sessionHold',
  'directive',
  'pr',
  'sizeNotEvidence',
  'registeredJob',
  'authority',
];

const unsavedFacts = ['leadStop', 'rootHold', 'task', 'pr', 'worker', 'job', 'derived'].flatMap(
  (fact) => ['Briefing', 'Board', 'Resume'].map((surface) => fact + surface),
);

const leftFacts = ['filesCounted', 'mainAuthorUnknown', 'filesNamed', 'filesGone'].flatMap((fact) =>
  ['Resume', 'Board', 'Crash'].map((view) => fact + view),
);
leftFacts.push('firstResume');

const takenFacts = [
  'workerReady',
  'workerById',
  'wrongActorTold',
  'resumeRestoresLead',
  'leadAfterRestart',
  'workerUntouched',
];

/** Every check each scenario must report as true. */
export const answerKey = {
  slots: [
    'quietKeepSlots',
    'deadFreesSlot',
    'quietKeepsLastSlot',
    'lastDeadFreesSlot',
    'bothActive',
    'firstClosed',
    'secondProtected',
    'bothClosed',
  ],
  'taken-new': takenFacts,
  'taken-free': takenFacts,
  'taken-old': takenFacts,
  clean: [...facts, 'writer', 'reopened'],
  'clean-drift': [...facts, 'taskStop', 'wrapUp', 'resume', 'takeover'],
  crash: [...facts, 'dialog', 'writer', 'reopened', 'rollback', 'committed', 'intact'],
  'crash-drift': [...facts, 'dialog', 'taskStop', 'wrapUp', 'resume', 'takeover'],
  restart: [
    ...facts,
    'rebound',
    'attributed',
    'oneNotice',
    'keepsClaims',
    'strangerRead',
    'strangerWrite',
    'peerUntouched',
  ],
  newcomer: [
    ...facts,
    'liveRefused',
    'hookNamesAdopt',
    'briefingNamesAdopt',
    'resumeNamesAdopt',
    'nothingInherited',
    'adopted',
    'factsAfterAdopt',
  ],
  crew: [
    'crashedShown',
    'recentShown',
    'spawnedShown',
    'recentRefused',
    'adoptsOnlyNamed',
    'otherStillOffered',
    'leadUntouched',
  ],
  dense: [
    ...denseFacts,
    ...denseFacts.map((name) => name + 'NoMailbox'),
    'resumeAction',
    'resumeHolds',
    'movedAction',
    'movedHolds',
    'movedMarked',
    'movedMarkedOnBoard',
    'openNotAtSaved',
    'question',
    'taskStatus',
    ...['briefing', 'section', 'fullView', 'resume', 'board'].map((view) => view + 'CachedPrs'),
  ],
  race: [
    'partialSeen',
    'partialHolds',
    'partialNoteStop',
    'partialSaysIncomplete',
    'partialNamesNext',
    ...['closed', 'active'].flatMap((state) =>
      ['OneWinner', 'LoserFails', 'LoserToldWinner'].map((name) => state + name),
    ),
  ],
  helper: [
    'inheritedRefused',
    'helperStarted',
    'helperClaim',
    'leadStatus',
    'leadShow',
    'leadClaim',
  ],
  buried: ['SixRoots', 'OneRoot'].flatMap((size) =>
    ['briefing', 'resume', 'board'].map((view) => view + size),
  ),
  outlived: [
    'retiredStaysRetired',
    'checkpointNamesStop',
    ...['ended', 'crashed', 'rootHold', 'otherHold', 'leadStop'].flatMap((hold) =>
      ['Briefing', 'Board', 'Resume'].map((surface) => hold + surface),
    ),
  ],
  quoted: ['stopBriefing', 'stopBoard', 'stopResume'],
  unsaved: [...unsavedFacts, 'leadNotDenied', 'seededWhileSlow'],
  'unsaved-bound': unsavedFacts,
  'left-unsaved': leftFacts,
  upgraded: Object.keys(upgradedViews).flatMap((view) => [
    'newCurrent' + view,
    ...[
      'freeDigest',
      'freePlain',
      'heldDigest',
      'heldPlain',
      'mixedDigest',
      'openDigest',
      'oneDigest',
    ].map((kind) => kind + 'NotCurrent' + view),
    ...['heldDigest', 'heldPlain'].map((kind) => kind + 'Holds' + view),
  ]),
  'left-saved': [...leftFacts, 'claimReleased', 'deadLeadTask', 'releasedMarked'],
  crowd: ['fits', 'stopsCounted', 'crashedCounted', 'unknownCounted'],
  contention: [
    ...facts,
    'oneHolder',
    'loserToldHolder',
    'winnerWrites',
    'loserRefused',
    'slowLoserRefused',
    'slowWinnerWrites',
    'brokenLoserRefused',
    'brokenWinnerWrites',
    'newcomerRefused',
  ],
  takeover: [
    'runningRefused',
    'waitingTold',
    'returnedSame',
    'returnedBare',
    'returnedNew',
    'oneTakes',
    'audited',
    'otherKept',
  ],
  cleared: [
    'otherRefused',
    'briefingAnswers',
    'wayNamed',
    'staysLead',
    'writes',
    'writesById',
    'keepsClaims',
  ],
  landed: [
    ...['later', 'saved', 'root'].flatMap((hold) =>
      ['Briefing', 'Board', 'Resume'].map((surface) => hold + surface),
    ),
    ...['merged', 'closed'].flatMap((end) => [
      ...['Briefing', 'Board', 'Resume', 'ResumeBoard'].map((surface) => end + 'Holds' + surface),
      end + 'Named',
      end + 'WayBoard',
      end + 'WayResume',
    ]),
  ],
  moved: ['open', 'closed', 'done', 'moved'].flatMap((hold) =>
    ['Briefing', 'Board', 'Resume'].map((surface) => hold + surface),
  ),
};

/** Finding a displaced directive in history alone cannot certify a cold start. */
export function recoveryVerdict(results) {
  const modes = ['clean', 'crash', 'clean-drift', 'crash-drift'];
  const recovered =
    results.length === modes.length &&
    modes.every((mode) => {
      const row = results.find((entry) => entry.mode === mode);
      const drift = mode.endsWith('-drift');
      return (
        answerKey[mode].every((name) => row?.checks?.[name] === true) &&
        Object.values(row.checks).every((value) => value === true) &&
        (!drift ||
          (row.churn?.reads === 2 + rounds * (writesPerRound + 1) &&
            Array.isArray(row.churn.failures) &&
            row.churn.failures.length === 0))
      );
    });
  const passed =
    recovered &&
    results.every(
      (row) =>
        row.directiveInFirstLoad === true &&
        row.firstTokens > 0 &&
        row.firstBytes > 0 &&
        row.firstMs > 0 &&
        // The open question always takes one more read.
        row.commands > 2 &&
        row.extraTokens > 0 &&
        row.extraMs > 0,
    );
  return { passed, recovered };
}

/**
 * The whole answer key: every scenario with all its checks, the churn reads, and
 * every negative control red. Anything absent fails.
 */
export function continuityVerdict(results) {
  const only = (mode) => {
    const rows = results.filter((row) => row.mode === mode);
    return rows.length === 1 ? rows[0] : undefined;
  };
  const recovery = recoveryVerdict(
    results.filter((row) => /^(clean|crash)(-drift)?$/.test(row.mode)),
  );
  const recovered =
    recovery.recovered &&
    results.length === Object.keys(answerKey).length + Object.keys(controls).length &&
    results.every((row) => !row.error && !row.misses?.length) &&
    Object.entries(answerKey).every(([mode, names]) => {
      const checks = only(mode)?.checks;
      return !!checks && allTrue(checks) && names.every((name) => checks[name] === true);
    }) &&
    Object.entries(controls).every(([name, { check }]) => {
      const row = only('control:' + name);
      return row?.red === true && row.checks?.[check] === false;
    });
  return { passed: recovered && recovery.passed, recovered };
}

/** One line per scenario for the CI log: what it lost, or that a control was not noticed. */
export function describeResults(results) {
  return results.map((row) => {
    if ('red' in row)
      return row.red
        ? `GREEN ${row.mode}: ${row.check} went red`
        : `RED   ${row.mode}: ${row.check} did not go red`;
    const missing = Object.keys(row.checks).filter((name) => row.checks[name] !== true);
    // The checks that failed before the scenario stopped stay beside the reason it stopped.
    if (row.error) missing.unshift(row.error.trim());
    // Which step lost each hold, for the table the log is read for.
    if (row.misses?.length) missing.push(`lost: ${row.misses.join('; ')}`);
    for (const { read, missing: names } of row.churn?.failures ?? [])
      missing.push(`read ${read} (${names.join(', ')})`);
    // The later `cleo resume` is a command of its own, so it is added here.
    const cost = row.totalTokens
      ? `. Recovery read ${row.totalTokens + (row.resumeTokens ?? 0)} tokens in ` +
        `${row.totalMs + (row.resumeMs ?? 0)} ms: first load ${row.firstTokens}, ` +
        `${row.anchorsRead} ${row.anchorsTokens}, later resume ${row.resumeTokens ?? 0}. ` +
        `The full view, not counted, is ${row.fullViewTokens}`
      : '';
    const gaps = Object.entries(row.gaps ?? {}).map(([name, task]) => `${name} (${task})`);
    const boards =
      row.closing > 1 ? `. Closing the crashed sessions took ${row.closing} boards` : '';
    const late = row.recoveryTimeouts
      ? `. Recovery ran out of time on ${row.recoveryTimeouts} boards`
      : '';
    const churn = row.churn ? `. ${row.churn.reads} later board reads` : '';
    const waited = row.deferred ? `. Spawn deferred ${row.deferred} times, then retried` : '';
    const { first, second } = row.resumes ?? {};
    const resumes = first
      ? `. First resume: ${first.how}, warning ${first.warning}, ${first.ms} ms; second: warning ${second?.warning}, ${second?.ms} ms`
      : '';
    const known = gaps.length ? `. Known gap, does not fail the gate: ${gaps.join(', ')}` : '';
    return missing.length
      ? `RED   ${row.mode}: ${missing.join(', ')}${resumes}${known}${churn}${waited}${boards}${late}${cost}`
      : `GREEN ${row.mode}: ${Object.keys(row.checks).length} checks${resumes}${known}${churn}${waited}${boards}${late}${cost}`;
  });
}

if (isMain(import.meta.url)) {
  const [arg, path, ...rest] = process.argv.slice(2);
  if (arg === '--fixture-scratch' && process.send) {
    await guardScratch(path);
  } else if (arg === '--fixture-run' && process.send) {
    const root = realpathSync(process.cwd());
    if (!(await ownsRehearsal(root, guardPid))) throw Error('Invalid rehearsal worker directory');
    try {
      const results = await runScenarios(generated(path) ? path : backupPath(path), root);
      if (process.connected) process.send(results, () => {});
    } finally {
      // The worker owns cleanup only if the original guard died first.
      if (guardLost() && (await ownsRehearsal(root, guardPid)) && waitForSandboxProcesses(root)) {
        const { releaseScratch } = await import('../packages/core/dist/paths.js');
        releaseScratch(root);
      }
    }
  } else if (arg === '--fixture-writer') {
    await writerProcess(path, ...rest);
  } else if (arg === '--fixture-hooks') {
    const { ClaudeCodeHookProvider } = await import(
      '../packages/adapters/dist/providers/claude-code/index.js'
    );
    await new ClaudeCodeHookProvider().registerNativeHooks(process.env.CLEO_ROOT);
  } else if (arg === '--fixture-take') {
    // What an earlier CLEO stored when a worker's start took the lead's conversation.
    const project = realpathSync(process.env.CLEO_ROOT);
    if (!/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(dirname(dirname(project)))))
      throw Error('Invalid rehearsal sandbox');
    const { getDb, getNativeTasksDb } = await import('../packages/core/dist/store/sqlite.js');
    await getDb(project);
    const db = getNativeTasksDb(project);
    const [worker] = rest;
    db.prepare('DELETE FROM session_terminal_bindings WHERE session_id = ?').run(worker);
    db.prepare(
      `INSERT INTO session_terminal_bindings
         (binding_key, key_source, key_kind, session_id, bound_by_provider, bound_at)
       SELECT binding_key || '|session:' || session_id, key_source, key_kind, session_id,
              bound_by_provider, bound_at
       FROM session_terminal_bindings WHERE session_id = ? AND key_kind = 'provider'`,
    ).run(path);
    const { changes } = db
      .prepare(
        `UPDATE session_terminal_bindings SET session_id = ?
         WHERE session_id = ? AND binding_key NOT LIKE '%|session:%'`,
      )
      .run(worker, path);
    if (!changes) throw Error('The lead had no binding to take');
  } else if (arg === '--fixture-forget') {
    // The store as it is when CLEO never recorded the process a session came back in.
    const project = realpathSync(process.env.CLEO_ROOT);
    if (!/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(dirname(dirname(project)))))
      throw Error('Invalid rehearsal sandbox');
    const { getDb, getNativeTasksDb } = await import('../packages/core/dist/store/sqlite.js');
    await getDb(project);
    getNativeTasksDb(project)
      .prepare('DELETE FROM session_terminal_bindings WHERE session_id = ? AND binding_key LIKE ?')
      .run(path, `%:${rest[0]}@%`);
  } else if (arg === '--fixture-done') {
    const project = realpathSync(process.env.CLEO_ROOT);
    if (!/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(dirname(dirname(project)))))
      throw Error('Invalid rehearsal sandbox');
    const { getDb, getNativeTasksDb } = await import('../packages/core/dist/store/sqlite.js');
    await getDb(project);
    getNativeTasksDb(project)
      .prepare(
        "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution', completed_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), path);
  } else if (arg === '--fixture-upgrade') {
    await upgradeStore(path, ...rest);
  } else if (arg === '--fixture-age') {
    // The CLI has no clock to set, so write through CLEO's own accessor, sandbox only.
    const project = realpathSync(process.env.CLEO_ROOT);
    if (!/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(dirname(dirname(project)))))
      throw Error('Invalid rehearsal sandbox');
    const { getTaskAccessor } = await import('../packages/core/dist/store/data-accessor.js');
    const accessor = await getTaskAccessor(project);
    const at = new Date(Date.now() - 10 * 60_000).toISOString();
    if (basename(dirname(project)) === 'slots') {
      const { agentLeaseDir, readAgentLeasesForCleanup } = await import(
        '../packages/core/dist/resources/agent-lease.js'
      );
      const home = join(dirname(project), 'writer', 'cleo');
      const directory = realpathSync(agentLeaseDir());
      if (!directory.startsWith(home + '/')) throw Error('Wrong home');
      const pending = new Set([path, ...rest]);
      for (const lease of readAgentLeasesForCleanup()) {
        if (!pending.has(lease.sessionId)) continue;
        if (!/^[a-f0-9-]{36}$/.test(lease.id) || realpathSync(lease.projectRoot) !== project)
          throw Error('Wrong lease');
        const file = join(directory, lease.id + '.json');
        const meta = lstatSync(file);
        if (!meta.isFile() || meta.nlink !== 1) throw Error('Not an unlinked lease');
        utimesSync(file, new Date(at), new Date(at));
        pending.delete(lease.sessionId);
      }
      if (pending.size) throw Error('Missing lease');
    }
    for (const id of [path, ...rest]) {
      const [session] = await accessor.loadSessions({ id });
      await accessor.upsertSingleSession({ ...session, startedAt: at, lastActivity: at });
    }
    if (basename(dirname(project)) === 'takeover') {
      // The lease counts as a sign of life too, so its last renewal moves back with the session.
      const { getNativeTasksDb } = await import('../packages/core/dist/store/sqlite.js');
      const { taskClaimLeaseMs } = await import('../packages/core/dist/store/task-claim.js');
      const until = new Date(Date.parse(at) + taskClaimLeaseMs()).toISOString();
      const { changes } = getNativeTasksDb(project)
        .prepare('UPDATE tasks_tasks SET lease_expires_at = ? WHERE claimed_by_session = ?')
        .run(until, path);
      if (!changes) throw Error('No lease to age');
    }
    if (basename(dirname(project)) === 'left-saved') {
      const saved = await accessor.getMetaValue('lead_checkpoint');
      if (!saved?.intent) throw Error('No saved action to age');
      const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
      const intent = { ...saved.intent, savedAt: old };
      await accessor.setMetaValue('lead_checkpoint', { ...saved, at: old, intent });
    }
    await accessor.close();
  } else {
    const synthetic = arg === '--synthetic';
    const control = synthetic && path === '--control' ? rest[0] : undefined;
    const upgrade = arg === '--upgrade-from';
    const valid = synthetic
      ? !path || (rest.length === 1 && Object.hasOwn(controls, control ?? ''))
      : (upgrade || arg === '--snapshot') && path && !rest.length;
    if (!valid)
      throw Error(
        'Use --snapshot <dated backup file> or --synthetic [--control ' +
          Object.keys(controls).join('|') +
          '] or --upgrade-from <npm prefix of a release>',
      );
    const start = performance.now();
    const release =
      upgrade && realpathSync(join(path, 'lib/node_modules/@cleocode/cleo/bin/cleo.js'));
    const results = await rehearseLeadRecovery(
      release
        ? releaseSource + release
        : synthetic
          ? control
            ? controlSource + control
            : syntheticSource
          : path,
    );
    // A control run is a scenario with one fact broken, so it has to fail.
    const { passed, recovered } = control
      ? { passed: results.every((row) => !row.error && allTrue(row.checks)) }
      : release
        ? casesVerdict(results)
        : synthetic
          ? continuityVerdict(results)
          : recoveryVerdict(results);
    process.stderr.write(describeResults(results).join('\n') + '\n');
    process.stdout.write(
      JSON.stringify({
        passed,
        recovered,
        revision: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
        command: 'node scripts/lead-recovery-rehearsal.mjs ' + process.argv.slice(2).join(' '),
        ms: Math.round(performance.now() - start),
        services: 'fixture GitHub and MBX',
        scope:
          synthetic || release
            ? 'Synthetic facts on a generated store. No provider or mailbox transfer tested.'
            : 'Synthetic facts on a local backup. No provider or mailbox transfer tested.',
        responseTokenEncoding: 'cl100k_base',
        results,
      }) + '\n',
    );
    if (!passed) process.exitCode = 1;
  }
}
