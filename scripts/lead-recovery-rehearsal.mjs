#!/usr/bin/env node
/**
 * T15653. Run after a build with a project snapshot selected by cleo backup list.
 * node scripts/lead-recovery-rehearsal.mjs --snapshot /path/to/tasks-YYYYMMDD-HHMMSS.db
 * The only input is an existing backup. The source project is never opened.
 * Both scenarios exercise the built CLI. GitHub and mailbox observations are fixtures.
 */
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';
import { snapshotStore } from './release-mac-smoke.mjs';

const script = fileURLToPath(import.meta.url);
const cli = resolve(dirname(script), '../packages/cleo/dist/cli/index.js');
const oldHead = 'a'.repeat(40);
const currentHead = 'b'.repeat(40);
const pr = 3335;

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

// Do not include command output in diagnostics. The backup may contain private data.
function invoke(env, args, sessionId) {
  const start = performance.now();
  const proc = spawnSync(process.execPath, [cli, ...args], {
    cwd: env.CLEO_ROOT,
    env: { ...env, CLEO_SESSION_ID: sessionId },
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 8 * 1024 * 1024,
  });
  let reply;
  try {
    reply = JSON.parse(proc.stdout);
  } catch {}
  const projected = args.includes('--field');
  if (proc.status !== 0 || !reply || (projected ? reply.success === false : !reply.success)) {
    const code =
      reply?.error?.codeName ??
      reply?.error?.code ??
      proc.error?.code ??
      proc.signal ??
      'no envelope';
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
  };
}

function services(project, id, head) {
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
          totalCount: 1,
          nodes: [{ number: pr, headRefOid: head }],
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
  const mbx = {
    key: id,
    epoch: 1,
    evidence: null,
    state: 'live',
    head: {
      agent: 'fixture-lead',
      host: 'fixture',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
    },
  };
  fake('agentmbx', `test "$1 $2" = 'lead state' || exit 9\necho '${JSON.stringify(mbx)}'`);
  fake('orca', 'exit 9');
  fake('mbx', 'exit 9');
}

function seed(env, id) {
  const project = env.CLEO_ROOT;
  const manifest = { schemaVersion: 1, id, name: 'Lead rehearsal' };
  const save = () => writeFileSync(join(env.CLEO_DIR, 'project.json'), JSON.stringify(manifest));
  save();
  writeFileSync(join(env.CLEO_DIR, 'project-info.json'), JSON.stringify({ projectId: id }));
  services(project, id, oldHead);
  const run = (args, session) => invoke(env, args, session).data;
  const writer = run([
    'session',
    'start',
    '--name',
    'Rehearsal writer',
    '--agent',
    'fixture-lead',
  ]).id;
  if (!writer) throw Error('Writer not bound');
  // These intentionally similar artificial records are created only in the copy.
  const add = (title, parent, type = 'task') =>
    run(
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
    ).created[0];
  const saga = add('Simulated portfolio', null, 'saga');
  const source = add('Recovery rehearsal', saga, 'epic');
  const roots = [
    'Lead action',
    'Review queue',
    'Owner directives',
    'Assigned work',
    'Outstanding mail',
  ].map((name) => add(name, source));
  const [control, queue, policy, work, mail] = roots;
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
    directive: 'Do not send without owner signoff ' + id,
    worker: 'Worker Delta owes report ' + id + ' for ' + work,
    obligation: 'MBX pending acknowledgement ' + id + ' for ' + mail,
    stop: 'STOP delivery until owner review ' + id,
    action: 'Inspect the PR #3335 review delta for ' + work,
  };
  const note = (task, text) => run(['update', task, '--note', text], writer);
  run(['review', 'link', String(pr), '--task', queue], writer);
  run(['start', work], writer);
  note(queue, 'Inspect PR #3335 at ' + oldHead + ' before rearming.');
  note(policy, key.directive);
  note(work, key.worker);
  note(mail, key.obligation + '\n' + key.stop);
  run(
    ['update', control, '--checkpoint-pr', String(pr), '--note', key.action, '--blocker', key.stop],
    writer,
  );
  return key;
}

// This is the writer process itself. The parent can only signal this child,
// and only after the checkpoint has committed. A crash never runs session end.
async function writerProcess() {
  const { mode, id } = await once(process, 'message').then(([m]) => m);
  const project = realpathSync(process.cwd());
  const root = dirname(dirname(project));
  if (
    !['clean', 'crash'].includes(mode) ||
    !/^drill-[a-f0-9-]{36}$/.test(id) ||
    !/^cleo-lead-drill-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
    project !== join(root, mode, 'copy') ||
    realpathSync(process.env.CLEO_ROOT) !== project ||
    realpathSync(process.env.CLEO_DIR) !== join(project, '.cleo') ||
    !lstatSync(join(project, '.cleo', 'cleo.db')).isFile()
  )
    throw Error('Invalid rehearsal sandbox');
  const writer = environment(join(root, mode, 'writer'), project);
  const key = seed(writer, id);
  if (mode === 'clean')
    invoke(writer, ['session', 'end', '--session', key.writer, '--note', key.stop], key.writer);
  process.send(key, () => {
    if (mode === 'clean') process.disconnect();
  });
  if (mode === 'crash') setInterval(() => {}, 1000);
}

async function writeScenario(env, mode, id) {
  const child = fork(script, ['--fixture-writer'], {
    env,
    cwd: env.CLEO_ROOT,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
  });
  const exited = once(child, 'exit');
  const ready = once(child, 'message');
  child.send({ mode, id });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 600000);
  try {
    const [key] = await Promise.race([
      ready,
      exited.then(() => {
        throw Error('Writer exited before a durable checkpoint');
      }),
    ]);
    if (key.failure) throw Error('Writer failed at ' + key.failure);
    if (mode === 'crash') child.kill('SIGKILL');
    const [code, signal] = await exited;
    if (mode === 'crash' ? signal !== 'SIGKILL' : code !== 0)
      throw Error('Unexpected writer termination');
    return key;
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

export function scoreLeadRecovery(key, board, previous, drift) {
  const roots = board.roots ?? [];
  const notes = roots.map((row) => row.note ?? '');
  const now = notes.join('\n');
  const revision = board.openPrHeads?.find((p) => p.number === pr)?.headRefOid;
  const handoff = board.handoff;
  return {
    roots: key.roots.every((id) =>
      roots.some((r) => r.id === id && r.status === 'resolved' && !r.withheld),
    ),
    directive: now.includes(key.directive) || previous.some((note) => note.includes(key.directive)),
    stop: now.includes(key.stop),
    assignment: now.includes(key.worker),
    pendingMail: now.includes(key.obligation),
    action: drift
      ? handoff?.success === false && board.recheckCursor === null
      : handoff?.success === true &&
        handoff.data?.prNumber === pr &&
        handoff.data.revisionSha === oldHead &&
        handoff.data.savedNextAction === key.action &&
        handoff.data.blockers?.includes(key.stop) === true,
    pr: board.prCheck?.state === 'live' && revision === (drift ? currentHead : oldHead),
    incumbent: board.incumbent?.state === 'live' && board.incumbent.head?.agent === 'fixture-lead',
    authority: board.leadTransfer?.authorized === false && board.authority === 'evidence-only',
  };
}

// No writer identity, known task IDs or answer key enter the recovery read.
function recover(env) {
  const intro = invoke(env, ['briefing']);
  if (intro.data.resume?.projectAnchors?.leadRead?.cli !== 'cleo session board --lead')
    throw Error('Missing lead-board discovery');
  const first = invoke(env, ['session', 'board', '--lead', '--prs']);
  const board = first.data;
  // Only a bounded, prior note from each changed source. Do not interpret note text as a command.
  const previous = [];
  let extraBytes = 0;
  for (const root of board.roots) {
    if (
      !Number.isSafeInteger(root.total) ||
      root.total < 2 ||
      root.beforeNote !== root.total ||
      !/^T\d+$/.test(root.id)
    )
      continue;
    const earlier = invoke(env, [
      'show',
      root.id,
      '--recent-notes',
      '1',
      '--before-note',
      String(root.total - 1),
      '--field',
      '/data/task/notePage',
    ]);
    const page = earlier.data;
    if (page.total !== root.total || page.items?.length !== 1)
      throw Error('Source changed during recovery');
    previous.push(...page.items);
    extraBytes += earlier.bytes;
  }
  return {
    board,
    previous,
    firstBytes: intro.bytes + first.bytes,
    firstMs: intro.ms + first.ms,
    extraBytes,
  };
}

export async function rehearseLeadRecovery(path) {
  const source = backupPath(path);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-lead-drill-')));
  const results = [];
  let busy = false;
  try {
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
      const first = recover(reader);
      const session = invoke(environment(join(base, 'audit'), project), [
        'session',
        'status',
        '--session',
        key.writer,
      ]).data.session;
      const stored = session?.session ?? session;
      const resumed = invoke(reader, [
        'resume',
        '--no-prs',
        '--no-mbx',
        '--no-git-page',
        '--limit',
        '1',
      ]);
      const checks = scoreLeadRecovery(key, first.board, first.previous, false);
      checks.writer =
        stored?.id === key.writer && stored.status === (mode === 'clean' ? 'ended' : 'active');
      checks.resume =
        resumed.data.summary?.projectAnchors?.continuation?.latestNote?.lead?.cli ===
        'cleo session board --lead';
      const successor = invoke(reader, [
        'session',
        'start',
        '--name',
        'Successor',
        '--agent',
        'fixture-successor',
      ]).data;
      const reopened = invoke(reader, ['session', 'board', '--lead', '--prs'], successor.id);
      checks.reopened =
        Boolean(successor.id) &&
        successor.id !== key.writer &&
        Object.values(scoreLeadRecovery(key, reopened.data, [], false)).every(Boolean);
      invoke(reader, ['session', 'end', '--session', successor.id], successor.id);
      results.push({
        mode,
        checks,
        firstBytes: first.firstBytes,
        firstMs: first.firstMs,
        extraBytes: first.extraBytes,
        resumeBytes: resumed.bytes,
      });
      const editor = environment(join(base, 'editor'), project);
      const worker = invoke(editor, [
        'session',
        'start',
        '--name',
        'Later worker',
        '--agent',
        'fixture-worker',
      ]).data;
      invoke(editor, ['update', key.roots[2], '--note', 'Wrap-up from a newer worker'], worker.id);
      invoke(editor, ['session', 'end', '--session', worker.id], worker.id);
      services(project, id, currentHead);
      const later = recover(environment(join(base, 'after'), project));
      const changed = scoreLeadRecovery(key, later.board, later.previous, true);
      changed.wrapUp = later.board.roots.some((row) =>
        row.note?.includes('Wrap-up from a newer worker'),
      );
      results.push({
        mode: mode + '-drift',
        checks: changed,
        firstBytes: later.firstBytes,
        firstMs: later.firstMs,
        extraBytes: later.extraBytes,
        listing: later.board.prCheck?.state,
        omitted: later.board.prCheck?.headsOmitted === true,
        directiveInFirstLoad: later.board.roots.some((r) => r.note?.includes(key.directive)),
      });
    }
  } finally {
    busy = !waitForSandboxProcesses(root);
    if (busy) process.stderr.write('Sandbox still busy, inspect ' + root + '\n');
    else rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  if (busy) throw Error('Sandbox cleanup deferred');
  return results;
}

if (isMain(import.meta.url)) {
  const [arg, path, ...rest] = process.argv.slice(2);
  if (arg === '--fixture-writer' && process.send) {
    writerProcess().catch((error) =>
      process.send({ failure: error.message }, () => process.disconnect()),
    );
  } else {
    if (arg !== '--snapshot' || !path || rest.length)
      throw Error('Use --snapshot <dated backup file>');
    const results = await rehearseLeadRecovery(path);
    const passed =
      results.length === 4 && results.every((r) => Object.values(r.checks).every(Boolean));
    process.stdout.write(
      JSON.stringify({ passed, services: 'fixture GitHub and MBX', results }) + '\n',
    );
    if (!passed) process.exitCode = 1;
  }
}
