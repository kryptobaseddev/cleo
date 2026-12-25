#!/usr/bin/env node
/**
 * T15653. Run after a build with a project snapshot selected by cleo backup list.
 * node scripts/lead-recovery-rehearsal.mjs --snapshot /path/to/tasks-YYYYMMDD-HHMMSS.db
 * The only input is an existing backup. The source project is never opened.
 * Both scenarios exercise the built CLI. GitHub and mailbox observations are fixtures.
 */
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  realpathSync,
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
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';
import { snapshotStore } from './release-mac-smoke.mjs';

const script = fileURLToPath(import.meta.url);
const guardPid = process.ppid;
const cli = resolve(dirname(script), '../packages/cleo/dist/cli/index.js');
const oldHead = 'a'.repeat(40);
const currentHead = 'b'.repeat(40);
const pr = 3335;
const sibling = 3336;
const siblingHead = 'c'.repeat(40);
const movedSibling = 'd'.repeat(40);
const rounds = 6;
const writesPerRound = 5;
let tokenizer;
// Opening a multi-GB snapshot may include migrations on the first session start.
const commandTimeoutMs = 360_000;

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
    CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

function guardLost() {
  return !process.connected || process.ppid !== guardPid;
}

// A synchronous wait would miss the guard's disconnect until the next command.
async function runChild(env, args, sessionId, fault = false) {
  if (guardLost()) throw Error('Rehearsal guard exited');
  const child = spawn(process.execPath, args, {
    cwd: env.CLEO_ROOT,
    env: { ...env, CLEO_SESSION_ID: sessionId },
    stdio: fault ? ['ignore', 'ignore', 'ignore', 'pipe'] : ['ignore', 'pipe', 'ignore'],
  });
  const chunks = [];
  let bytes = 0;
  let failure;
  const stop = () => child.kill('SIGKILL');
  process.once('disconnect', stop);
  const timer = setTimeout(() => {
    failure = 'Rehearsal command timed out';
    stop();
  }, commandTimeoutMs);
  child.stdio[fault ? 3 : 1].on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) {
      failure = 'Rehearsal command output too large';
      stop();
    } else chunks.push(chunk);
  });
  try {
    const [status, signal] = await once(child, 'close');
    if (guardLost()) throw Error('Rehearsal guard exited');
    if (failure) throw Error(failure);
    return { status, signal, stdout: Buffer.concat(chunks).toString() };
  } finally {
    clearTimeout(timer);
    process.off('disconnect', stop);
  }
}

// Do not include command output in diagnostics. The backup may contain private data.
async function invoke(env, args, sessionId) {
  const start = performance.now();
  const proc = await runChild(env, [cli, ...args], sessionId);
  let reply;
  try {
    reply = JSON.parse(proc.stdout);
  } catch {}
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
    bytes: Buffer.byteLength(proc.stdout),
    ms: Math.ceil(performance.now() - start),
    // Count only reads we would show a returning agent. Never persist their text.
    responseTokens: () => {
      tokenizer ??= getEncoding('cl100k_base');
      return tokenizer.encode(proc.stdout, [], []).length;
    },
  };
}

function services(project, id, head, other = siblingHead) {
  const bin = join(project, 'bin');
  mkdirSync(bin, { recursive: true });
  const fake = (name, body) =>
    writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  const view = {
    state: 'OPEN',
    mergedAt: null,
    headRefOid: head,
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  };
  const listing = {
    data: {
      repository: {
        id: 'test-repo',
        p3335: { number: pr, state: 'OPEN' },
        pullRequests: {
          totalCount: 2,
          nodes: [
            { number: pr, headRefOid: head },
            { number: sibling, headRefOid: other },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
  fake(
    'gh',
    `case "$1 $2 $3" in
    "pr view 3335") echo '${JSON.stringify(view)}' ;;
    "api graphql "*) echo '${JSON.stringify(listing)}' ;;
    *) exit 9 ;;
  esac`,
  );
  fake('agentmbx', fixtureMailbox(id));
  fake('orca', 'exit 9');
  fake('mbx', 'exit 9');
}

async function seed(env, id) {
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
  // These intentionally similar artificial records are created only in the copy.
  const add = async (title, parent, type = 'task') =>
    (
      await run(
        [
          'add',
          title + ' ' + randomUUID(),
          '--force-duplicate',
          '--type',
          type,
          ...(parent ? ['--parent', parent] : []),
          '--description',
          'A simulated item for a local project recovery rehearsal',
          '--acceptance',
          'Recover the assigned work|Retain the exact instruction|Expose every review hold|Resolve the current revision|Preserve pending obligations',
        ],
        writer,
      )
    ).created[0];
  const saga = await add('Simulated portfolio', null, 'saga');
  const source = await add('Recovery rehearsal', saga, 'epic');
  const roots = [];
  for (const name of [
    'Lead action',
    'Review queue',
    'Owner directives',
    'Assigned work',
    'Outstanding mail',
  ])
    roots.push(await add(name, source));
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
  await invoke(
    { ...env, CLAUDE_CODE_SESSION_ID: fixtureLeadSession },
    [
      'update',
      control,
      '--checkpoint-pr',
      String(pr),
      '--note',
      key.action,
      '--blocker',
      key.blocker,
    ],
    writer,
  );
  const { task } = await run(['show', control, '--recent-notes', '1'], writer);
  key.receiptId = savedReceipt(task.notePage.items[0])?.receiptId;
  if (!key.receiptId) throw Error('Missing checkpoint receipt');
  return key;
}

// Only this disposable CLI process installs the fault. Kill it after SQLite
// changed the target row, before control can return to the transaction owner.
async function writerProcess(task, id) {
  const project = realpathSync(process.cwd());
  const root = dirname(dirname(project));
  if (
    !/^T\d+$/.test(task) ||
    !/^drill-[a-f0-9-]{36}$/.test(id) ||
    !/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    project !== join(root, 'crash', 'copy') ||
    realpathSync(process.env.CLEO_ROOT) !== project ||
    realpathSync(process.env.CLEO_DIR) !== join(project, '.cleo') ||
    !lstatSync(join(project, '.cleo', 'cleo.db')).isFile() ||
    lstatSync(join(project, '.cleo', 'cleo.db')).nlink !== 1
  )
    throw Error('Invalid rehearsal sandbox');
  const marker = 'Uncommitted ' + id;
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
          writeSync(3, id);
          process.kill(process.pid, 'SIGKILL');
        }
        return result;
      };
    }
    return statement;
  };
  process.argv = [process.execPath, cli, 'update', task, '--note', marker];
  await import(pathToFileURL(cli).href);
}

async function writeScenario(env, mode, id) {
  const key = await seed(env, id);
  // A killed writer cannot leave an end note. A peer's earlier STOP must survive its crash.
  key.stopSession =
    mode === 'clean'
      ? key.writer
      : (
          await invoke(env, [
            'session',
            'start',
            '--name',
            'Earlier coordinator',
            '--agent',
            'fixture-peer',
          ])
        ).data.id;
  if (!key.stopSession || (mode === 'crash' && key.stopSession === key.writer))
    throw Error('Missing independent hold writer');
  await finish(env, key.stopSession, key.sessionStop);
  if (mode === 'clean') return key;
  const task = key.roots[3];
  const page = ['show', task, '--recent-notes', '1', '--field', '/data/task/notePage'];
  const before = (await invoke(env, page, key.writer)).data;
  const child = await runChild(env, [script, '--fixture-writer', task, id], key.writer, true);
  if (child.signal !== 'SIGKILL' || child.stdout !== id)
    throw Error('Crash injection did not observe a task update inside a transaction');
  return { ...key, before };
}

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

/** Score visible facts separately from authority to take over. */
export function scoreLeadRecovery(key, board, previous, drift) {
  const roots = board.roots ?? [];
  const [control, queue, policy, work, mail] = key.roots;
  const note = (id) =>
    (roots.find((r) => r.id === id)?.note ?? '').replace(
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /,
      '',
    );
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
        : note(policy) === key.directive || previous.some((item) => item.includes(key.directive)),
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

// No writer identity, known task IDs or answer key enter the recovery read.
async function recover(env) {
  const intro = await invoke(env, ['briefing']);
  if (intro.data.resume?.projectAnchors?.leadRead?.cli !== 'cleo session board --lead')
    throw Error('Missing lead-board discovery');
  const first = await invoke(env, ['session', 'board', '--lead', '--prs']);
  const board = first.data;
  // One bounded diagnostic page per changed root, even after multiple wrap-ups.
  const previous = [];
  let extraBytes = 0;
  let extraTokens = 0;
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
    extraBytes += earlier.bytes;
    extraTokens += earlier.responseTokens();
  }
  return {
    board,
    anchors: intro.data.resume.projectAnchors,
    previous,
    firstBytes: intro.bytes + first.bytes,
    firstMs: intro.ms + first.ms,
    firstTokens: intro.responseTokens() + first.responseTokens(),
    extraBytes,
    extraTokens,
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

/** Rehearse clean end and interrupted write on independent copies of one backup. */
export async function rehearseLeadRecovery(path) {
  const source = backupPath(path);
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

// Axiom had a stable checkpoint target while a different PR advanced. Check every
// intermediate state, so a later repair can never hide an earlier lost instruction.
async function exerciseChurn(base, project, id, key) {
  services(project, id, oldHead, movedSibling);
  const failures = [];
  const sessions = new Set();
  let reads = 0;
  let bytes = 0;
  let responseTokens = 0;
  let ms = 0;
  const check = async (latest) => {
    const reader = environment(join(base, 'probe-' + reads), project);
    const page = await invoke(reader, ['session', 'board', '--lead', '--prs']);
    const checks = scoreLeadRecovery(key, page.data, [], 'sibling');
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
  await check();
  let latest;
  for (let round = 0; round < rounds; round++) {
    const editor = environment(join(base, 'editor-' + round), project);
    const agent = 'fixture-worker-' + (round % 2);
    const { data: worker } = await invoke(editor, [
      'session',
      'start',
      '--name',
      'Later worker ' + round,
      '--agent',
      agent,
    ]);
    if (!worker.id || worker.id === key.writer || sessions.has(worker.id))
      throw Error('Missing independent worker');
    sessions.add(worker.id);
    for (let n = 0; n < writesPerRound; n++) {
      latest = watcherNote(round, n);
      await invoke(editor, ['update', key.roots[2], '--note', latest], worker.id);
      await check(latest);
    }
    await finish(editor, worker.id);
    await check(latest);
  }
  return { reads, bytes, responseTokens, ms, failures };
}

function watcherNote(round, n) {
  return 'Watcher update ' + round + '.' + n;
}

async function runScenarios(source, root) {
  const results = [];
  const seedDb = join(root, 'seed.db');
  snapshotStore(source, seedDb);
  for (const mode of ['clean', 'crash']) {
    const base = join(root, mode),
      project = join(base, 'copy');
    const dir = join(project, '.cleo');
    mkdirSync(dir, { recursive: true });
    copyFileSync(seedDb, join(dir, 'cleo.db'), constants.COPYFILE_FICLONE);
    mkdirSync(join(project, '.git'));
    const id = 'drill-' + randomUUID();
    const key = await writeScenario(environment(join(base, 'writer'), project), mode, id);
    const reader = environment(join(base, 'reader'), project);
    const first = await recover(reader);
    const session = (
      await invoke(environment(join(base, 'audit'), project), [
        'session',
        'status',
        '--session',
        key.writer,
      ])
    ).data.session;
    const stored = session?.session ?? session;
    const resumed = await invoke(reader, [
      'resume',
      '--no-prs',
      '--no-mbx',
      '--no-git-page',
      '--limit',
      '1',
    ]);
    const checks = scoreLeadRecovery(key, first.board, first.previous, false);
    checks.taskStatus = recoveredTaskStatus(key, first.anchors, mode);
    if (mode === 'crash') {
      const after = (
        await invoke(reader, [
          'show',
          key.roots[3],
          '--recent-notes',
          '1',
          '--field',
          '/data/task/notePage',
        ])
      ).data;
      checks.rollback =
        key.before.items?.length === 1 &&
        key.before.items[0].includes(key.worker) &&
        after.total === key.before.total &&
        after.items?.[0] === key.before.items[0];
    }
    checks.writer =
      stored?.id === key.writer && stored.status === (mode === 'clean' ? 'ended' : 'active');
    checks.resume =
      resumed.data.summary?.projectAnchors?.continuation?.latestNote?.lead?.cli ===
      'cleo session board --lead';
    const successor = (
      await invoke(reader, [
        'session',
        'start',
        '--name',
        'Successor',
        '--agent',
        'fixture-successor',
      ])
    ).data;
    const reopened = await invoke(reader, ['session', 'board', '--lead', '--prs'], successor.id);
    checks.reopened =
      Boolean(successor.id) &&
      successor.id !== key.writer &&
      Object.values(scoreLeadRecovery(key, reopened.data, [], false)).every(Boolean);
    await finish(reader, successor.id);
    results.push({
      mode,
      checks,
      unscannedSessions: first.board.unscannedSessions ?? 0,
      directiveInFirstLoad: scoreLeadRecovery(key, first.board, [], false).directive,
      firstBytes: first.firstBytes,
      firstMs: first.firstMs,
      firstTokens: first.firstTokens,
      extraBytes: first.extraBytes,
      extraTokens: first.extraTokens,
      resumeBytes: resumed.bytes,
      resumeTokens: resumed.responseTokens(),
    });
    const churn = await exerciseChurn(base, project, id, key);
    services(project, id, currentHead, movedSibling);
    const later = await recover(environment(join(base, 'after'), project));
    const changed = scoreLeadRecovery(key, later.board, later.previous, 'primary');
    changed.taskStatus = recoveredTaskStatus(key, later.anchors, mode);
    changed.wrapUp =
      later.previous.some((note) => note.endsWith(watcherNote(rounds - 1, writesPerRound - 2))) &&
      later.board.roots.some(
        (row) =>
          row.id === key.roots[2] &&
          row.note?.endsWith(watcherNote(rounds - 1, writesPerRound - 1)),
      );
    results.push({
      mode: mode + '-drift',
      checks: changed,
      unscannedSessions: later.board.unscannedSessions ?? 0,
      firstBytes: later.firstBytes,
      firstMs: later.firstMs,
      firstTokens: later.firstTokens,
      extraBytes: later.extraBytes,
      extraTokens: later.extraTokens,
      churn,
      listing: later.board.prCheck?.state,
      omitted: later.board.prCheck?.headsOmitted === true,
      directiveInFirstLoad: scoreLeadRecovery(key, later.board, [], 'primary').directive,
    });
  }
  return results;
}

/** Finding a displaced directive in history alone cannot certify a cold start. */
export function recoveryVerdict(results) {
  const modes = ['clean', 'crash', 'clean-drift', 'crash-drift'];
  const required = [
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
  ];
  const recovered =
    results.length === modes.length &&
    modes.every((mode) => {
      const row = results.find((entry) => entry.mode === mode);
      const drift = mode.endsWith('-drift');
      const extra = drift ? ['wrapUp'] : ['writer', 'resume', 'reopened'];
      if (mode === 'crash') extra.push('rollback');
      return (
        [...required, ...extra].every((name) => row?.checks?.[name] === true) &&
        Object.values(row.checks).every((value) => value === true) &&
        (!drift ||
          (row.churn?.reads === 1 + rounds * (writesPerRound + 1) &&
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
        row.firstMs > 0,
    );
  return { passed, recovered };
}

if (isMain(import.meta.url)) {
  const [arg, path, ...rest] = process.argv.slice(2);
  if (arg === '--fixture-scratch' && process.send) {
    await guardScratch(path);
  } else if (arg === '--fixture-run' && process.send) {
    const root = realpathSync(process.cwd());
    if (!(await ownsRehearsal(root, guardPid))) throw Error('Invalid rehearsal worker directory');
    try {
      const results = await runScenarios(backupPath(path), root);
      if (process.connected) process.send(results, () => {});
    } finally {
      // The worker owns cleanup only if the original guard died first.
      if (guardLost() && (await ownsRehearsal(root, guardPid)) && waitForSandboxProcesses(root)) {
        const { releaseScratch } = await import('../packages/core/dist/paths.js');
        releaseScratch(root);
      }
    }
  } else if (arg === '--fixture-writer') {
    await writerProcess(path, rest[0]);
  } else {
    if (arg !== '--snapshot' || !path || rest.length)
      throw Error('Use --snapshot <dated backup file>');
    const results = await rehearseLeadRecovery(path);
    const { passed, recovered } = recoveryVerdict(results);
    process.stdout.write(
      JSON.stringify({
        passed,
        recovered,
        services: 'fixture GitHub and MBX',
        scope: 'Synthetic facts on a local backup. No provider or mailbox transfer tested.',
        responseTokenEncoding: 'cl100k_base',
        results,
      }) + '\n',
    );
    if (!passed) process.exitCode = 1;
  }
}
