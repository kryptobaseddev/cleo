/** Offline project-only restore, with and without a machine checkpoint (T15818). */
import { hash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import {
  holdBackgroundJob,
  registerBackgroundJob,
} from '@cleocode/core/sessions/background-jobs.js';
import {
  LEAD_CHECKPOINT_KEY,
  LEAD_CHECKPOINT_PREVIOUS_KEY,
  type LeadCrashCheckpoint,
} from '@cleocode/core/sessions/lead-checkpoint.js';
import { computeLeadContinuity } from '@cleocode/core/sessions/resume-board.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { loadNodeSqliteDrizzle } from '@cleocode/core/store/drizzle-node-sqlite.js';
import { runBracketedMigrations } from '@cleocode/core/store/migration-runner.js';
import { exportPortableBundle } from '@cleocode/core/store/portable-bundle.js';
import { importPortableBundle } from '@cleocode/core/store/portable-bundle-import.js';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { doctorHeavyCommandHookCommand } from '../../../cli/commands/doctor-heavy-command-hook.js';
import { SessionHandler } from '../session.js';

const projectId = 'checkpoint-restore';
const manifest = formatProjectManifest({
  schemaVersion: 1,
  id: projectId,
  name: 'Restore fixture',
  resumeAnchors: {
    schemaVersion: 1,
    projectId,
    rootTaskIds: ['T2'],
    source: { kind: 'task', id: 'T2' },
    continuation: { kind: 'task', id: 'T1' },
  },
});
const at = '2026-12-19T10:20:30.000Z';
const sessionId = 'ses_20261219010000_dead00';
const head = 'a'.repeat(40);
const second = 'b'.repeat(40);
const intent = { savedNextAction: 'Review PR #430', blockers: ['HOLD release until QA signs off'] };
const crash = { lead: true, crashCheckpoint: true };
const board = (params: Parameters<SessionHandler['query']>[1]) =>
  new SessionHandler().query('board', params);
/** A saved crash snapshot of the lead. */
const stored: LeadCrashCheckpoint = {
  version: 1,
  phase: 'active',
  at,
  externalAt: at,
  sessionId,
  agent: 'lead',
  officeEpoch: 3,
  taskId: 'T1',
  intent: { ...intent, note: 'saved' },
  tasks: [],
  prs: [],
  workers: [],
  jobs: [],
  mail: [],
  openPrHeads: [{ number: 430, headRefOid: head }],
  omitted: { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 },
  warnings: [],
};

let scratch: string;
let root: string;

function isolate(name: string) {
  root = join(scratch, name);
  const home = join(scratch, name + '-home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_ROOT', root);
  vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
}

beforeEach(() => {
  scratch = allocateScratch({ owner: 'session.board', purpose: 'checkpoint-restore' });
  isolate('source');
  mkdirSync(join(root, '.cleo'), { recursive: true });
  writeFileSync(join(root, '.cleo', 'project.json'), manifest);
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId }));
  vi.stubEnv('CLEO_SESSION_ID', undefined);
  vi.stubEnv('CLEO_AGENT_ID', undefined);
  vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
  vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
});

afterEach(async () => {
  await awaitBackgroundOps();
  await closeAllDatabases();
  vi.unstubAllEnvs();
  await releaseScratch(scratch);
});

async function restore() {
  await awaitBackgroundOps();
  await closeAllDatabases();
  const bundlePath = join(scratch, 'project.cleobundle.tar.gz');
  await exportPortableBundle({
    scope: 'project',
    projectRoot: root,
    outputPath: bundlePath,
    label: 'checkpoint',
  });
  isolate('restored');
  const report = await importPortableBundle({
    bundlePath,
    target: root,
    cwd: scratch,
    requireLossless: true,
  });
  expect(report.lossless).toBe(true);
}

it('preserves the complete current crash snapshot through project backup export and import', async () => {
  await (await getTaskAccessor(root)).setMetaValue(LEAD_CHECKPOINT_KEY, stored);
  expect(await board(crash)).toMatchObject({ success: true, data: stored });
  await restore();
  expect(await (await getTaskAccessor(root)).getMetaValue(LEAD_CHECKPOINT_KEY)).toEqual(stored);
  expect(await board(crash)).toMatchObject({ success: true, data: stored });
});

it('shows no command of a held or unregistered job in the crash checkpoint read (T16039)', async () => {
  const { id } = await registerBackgroundJob(root, {
    command: './held-command',
    purpose: 'watch merges',
    restartHint: './held-restart',
    sessionId,
  });
  const job = {
    id,
    sessionId,
    purpose: 'watch merges',
    command: './held-command',
    restartHint: './held-restart',
    pid: null,
    registeredAt: at,
    state: 'gone' as const,
  };
  const jobs = [job, { ...job, id: 'job_0000lost' }];
  const accessor = await getTaskAccessor(root);
  await accessor.setMetaValue(LEAD_CHECKPOINT_KEY, { ...stored, jobs });
  await accessor.setMetaValue(LEAD_CHECKPOINT_PREVIOUS_KEY, { ...stored, jobs });
  const hold = await holdBackgroundJob(root, id, 'Wait for the owner');
  const current = await board(crash);
  const previous = await board({ ...crash, cursor: 'previous' });
  const held = { id, restartHold: hold, releaseCommand: expect.stringContaining(hold.id) };
  expect(current).toMatchObject({ success: true, data: { jobs: [held] } });
  expect(previous).toMatchObject({
    success: true,
    data: { jobs: [held, { id: 'job_0000lost', hold: 'hold unknown, check the job' }] },
  });
  expect(JSON.stringify([current, previous])).not.toMatch(/held-(?:command|restart)/);
});

it('recovers the .19 stamped note and queue after a lead disappears before session end', async () => {
  // v2026.12.19 shipped two late migrations before the earlier-dated claim epoch series.
  const shipped = resolve(
    import.meta.dirname,
    '../../../../../core/migrations/drizzle-cleo-project',
  );
  const folder = join(scratch, 'legacy');
  for (const name of readdirSync(shipped)) {
    if (name < '20261222' || name.includes('_t15476-') || name.includes('_t15568-'))
      cpSync(join(shipped, name), join(folder, name), { recursive: true });
  }
  const receiptId = 'abcdef00-1111-4222-8333-123456789abc';
  const sourceTaskIds = ['T1', 'T2'];
  const stamp = '2026-12-19 10:20:30 UTC: ';
  const queue =
    stamp +
    JSON.stringify({
      openPRs: [
        { number: 430, head, receiptId },
        { number: 431, head: second },
      ],
    });
  const leadHandoff = { sourceTaskIds, prNumber: 430, revisionSha: head, receiptId, ...intent };
  const queueDigest = hash(
    'sha256',
    JSON.stringify([
      hash('sha256', manifest),
      sourceTaskIds,
      queue,
      receiptId,
      head,
      'success',
      intent.savedNextAction,
      intent.blockers,
    ]),
  );
  const note = stamp + JSON.stringify({ leadHandoff, queueDigest });
  const db = new DatabaseSync(join(root, '.cleo', 'cleo.db'));
  try {
    runBracketedMigrations(db, loadNodeSqliteDrizzle()({ client: db }), [{ folder }]);
    expect(
      db
        .prepare("SELECT name FROM pragma_table_info('tasks_tasks') WHERE name='claim_epoch'")
        .get(),
    ).toBeUndefined();
    const insert = db.prepare(
      "INSERT INTO tasks_tasks (id, title, type, notes_json) VALUES (?, ?, 'task', ?)",
    );
    insert.run(
      'T1',
      'Continuation',
      JSON.stringify([note, '2026-12-19 10:20:31 UTC: worker update']),
    );
    insert.run('T2', 'Queue', JSON.stringify([queue]));
    db.prepare(
      "INSERT INTO tasks_audit_log (id, action, task_id, details_json) VALUES ('link', 'pr.link', 'T2', ?)",
    ).run(
      JSON.stringify({
        id: receiptId,
        taskId: 'T2',
        prNumber: 430,
        state: 'OPEN',
        headSha: head,
        ciState: 'success',
        recordedAt: at,
      }),
    );
    db.prepare(
      "INSERT INTO tasks_sessions (id, name, status, started_at, last_activity) VALUES (?, 'lead', 'active', ?, ?)",
    ).run(sessionId, at, at);
    db.prepare(
      "INSERT INTO session_terminal_bindings (binding_key,key_source,key_kind,session_id) VALUES ('ppid:999999999@gone','process','ppid',?)",
    ).run(sessionId);
  } finally {
    db.close();
  }
  await restore();
  const offline = { mbx: false, prs: false };
  const view = await computeLeadContinuity(root, { ...offline, reconcile: true });
  expect(view).toMatchObject({
    ...intent,
    checkpoint: { taskId: 'T1', savedAt: at, pr: { number: 430, head } },
    holds: [{ text: intent.blockers[0] }],
    transferAuthorized: false,
  });
  expect(await board({ resume: true, ...offline })).toMatchObject({ success: true, data: intent });
  const openPrHeads = [
    { number: 430, headRefOid: head },
    { number: 431, headRefOid: second },
  ];
  expect(await board(crash)).toMatchObject({
    success: true,
    data: {
      source: 'continuation-note',
      ownerWait: { state: 'unknown' },
      reason: expect.stringMatching(/no crash checkpoint/i),
      at,
      taskId: 'T1',
      intent,
      holds: [{ text: intent.blockers[0] }],
      openPrHeads,
      transferAuthorized: false,
      expansion: { note: expect.stringContaining('before-note 1') },
    },
  });
  const lead = await board({ lead: true, ...offline });
  expect(lead).toMatchObject({ data: { continuation: 'T1', handoffState: 'held' } });
  for (const value of [intent.savedNextAction, ...intent.blockers, head, second])
    expect(JSON.stringify(lead)).toContain(value);
  const accessor = await getTaskAccessor(root);
  expect(await accessor.getMetaValue(LEAD_CHECKPOINT_KEY)).toBeNull();
  const previous = await board({ ...crash, cursor: 'previous' });
  expect(previous).not.toHaveProperty('data.ownerWait');
  expect(previous).toMatchObject({
    data: { reason: expect.stringMatching(/previous/i), fix: expect.stringContaining('cleo ') },
  });

  // A changed queue cannot supply other PR heads. Retirement ends the search.
  await accessor.updateTaskFields('T2', {
    notesJson: JSON.stringify([queue.replace(second, 'c'.repeat(40))]),
  });
  expect(await board(crash)).toMatchObject({ data: { openPrHeads: [openPrHeads[0]] } });
  const conflict = 'Review PR #431';
  await accessor.updateTaskFields('T1', {
    notesJson: JSON.stringify([note.replace(intent.savedNextAction, conflict)]),
  });
  const historical = await board(crash);
  expect(historical).toMatchObject({ data: { historicalContext: { text: conflict } } });
  expect(historical).not.toHaveProperty('data.intent.savedNextAction');
  await accessor.updateTaskFields('T1', {
    notesJson: JSON.stringify([note, '{"leadHandoff":null}']),
  });
  expect(await board(crash)).toMatchObject({
    data: { source: 'unavailable', fix: expect.stringContaining('cleo show T1') },
  });
});

it('names the question hook fix until the hooks are installed (T15705, T15984)', async () => {
  const settings = join(root, '.claude', 'settings.local.json');
  const mine = { matcher: 'Write', hooks: [{ type: 'command', command: 'mine' }] };
  mkdirSync(join(root, '.claude'));
  writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [mine] } }));
  // The doctor also probes the `cleo` the hooks would call.
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'cleo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  vi.stubEnv('PATH', bin + ':/usr/bin:/bin');

  const command = 'cleo doctor heavy-command-hook --fix';
  expect(await board(crash)).toMatchObject({
    data: {
      checkpoint: null,
      fix: command,
      ownerWait: { state: 'unknown', hooks: 'missing', fix: command },
      transferAuthorized: false,
    },
  });
  expect(JSON.stringify(await board({ lead: true, mbx: false, prs: false }))).not.toContain(
    command,
  );
  const previous = await board({ ...crash, cursor: 'previous' });
  expect(previous).not.toHaveProperty('data.ownerWait');
  expect(previous).toHaveProperty('data.fix', 'cleo session board --lead --crash-checkpoint');

  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const exitCode = process.exitCode;
  await doctorHeavyCommandHookCommand.run?.({
    args: { _: [], fix: true },
    rawArgs: ['--fix'],
    cmd: doctorHeavyCommandHookCommand,
  });
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  const { hooks } = JSON.parse(readFileSync(settings, 'utf-8'));
  expect(hooks.PreToolUse[0]).toEqual(mine);
  expect(JSON.stringify(hooks)).toContain('# cleo-owner-wait');
  // Still unknown: installed hooks do not prove that no question is waiting.
  const after = await board(crash);
  expect(after).toMatchObject({
    data: {
      checkpoint: null,
      fix: 'cleo session board --lead',
      ownerWait: { state: 'unknown' },
      transferAuthorized: false,
    },
  });
  expect(after).not.toHaveProperty('data.ownerWait.fix');

  // An incomplete installation needs the same repair.
  writeFileSync(settings, JSON.stringify({ hooks: { ...hooks, PostToolUse: [] } }));
  expect(await board(crash)).toMatchObject({
    data: { fix: command, ownerWait: { state: 'unknown', hooks: 'outdated', fix: command } },
  });

  // A saved snapshot keeps its intent with or without the hooks.
  writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [mine] } }));
  await (await getTaskAccessor(root)).setMetaValue(LEAD_CHECKPOINT_KEY, stored);
  expect(await board(crash)).toMatchObject({
    data: { intent, ownerWait: { state: 'unknown', hooks: 'missing', fix: command } },
  });
  writeFileSync(settings, JSON.stringify({ hooks }));
  const restored = await board(crash);
  expect(restored).toMatchObject({ data: { intent, ownerWait: { state: 'unknown' } } });
  expect(restored).not.toHaveProperty('data.ownerWait.fix');
});

it('explains an absent or unreadable checkpoint and gives an executable recovery read', async () => {
  const accessor = await getTaskAccessor(root);
  expect(await board(crash)).toMatchObject({
    data: {
      checkpoint: null,
      ownerWait: { state: 'unknown' },
      reason: expect.stringMatching(/no crash checkpoint/i),
      fix: expect.stringContaining('cleo '),
    },
  });
  await accessor.setMetaValue(LEAD_CHECKPOINT_KEY, { version: 99 });
  expect(await board(crash)).toMatchObject({
    data: {
      reason: expect.stringMatching(/invalid|unsupported/i),
      fix: expect.stringContaining('cleo '),
    },
  });
});
