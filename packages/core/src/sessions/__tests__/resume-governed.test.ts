import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as paths from '../../paths.js';
import {
  admissionDir,
  LEDGER_VERSION,
  type LedgerEntry,
} from '../../resources/admission-ledger.js';
import { runJobsDir } from '../../resources/run-admission.js';
import { hostBackgroundJobProbe, registerBackgroundJob } from '../background-jobs.js';
import { readGovernedRuns } from '../resume-governed.js';

const git = vi.hoisted(() => vi.fn());
vi.mock('../resume-git.js', () => ({ readResumeCheckouts: git }));

let home: string;
let root: string;
let linked: string;
let ledger: string;
let runners: string;
const main = '1'.repeat(40);
const revision = '2'.repeat(40);
const now = Date.now();
const start = (pid: number) => 'start ' + pid;
function entry(pid: number, cwd = root): LedgerEntry {
  return {
    id: pid + '-' + now + '-abcd01',
    nonce: 'private-token',
    pid,
    host: hostname(),
    startedAt: start(pid),
    label: 'run:test-run',
    command: 'do-private-stuff --token secret',
    cwd,
    footprintBytes: 1234,
    state: 'admitted',
    enqueuedAtMs: now - 2000,
    admittedAtMs: now - 1000,
    heartbeatAtMs: Date.now(),
    toolGroups: [],
  };
}
function write(...entries: LedgerEntry[]) {
  writeFileSync(ledger, JSON.stringify({ version: LEDGER_VERSION, entries }));
}
function register(pid: number, target: string, kind = 'worker') {
  return registerBackgroundJob(root, {
    pid,
    target,
    kind,
    command: 'send private',
    purpose: 'private-' + target,
    restartHint: 'never replay',
    sessionId: 'private-session',
  });
}
beforeEach(() => {
  home = paths.allocateScratch({ owner: 'resume-governed', purpose: 'synthetic-runners' });
  vi.spyOn(paths, 'getCleoHome').mockReturnValue(home);
  root = join(home, 'root');
  linked = join(home, 'other-checkout');
  ledger = join(admissionDir(home), 'ledger.json');
  runners = runJobsDir(home);
  for (const path of [join(root, '.cleo'), linked, admissionDir(home), runners])
    mkdirSync(path, { recursive: true });
  git.mockReset().mockResolvedValue({
    checkouts: [
      { path: root, head: main },
      { path: linked, head: revision, taskId: 'T9999' },
    ],
  });
  vi.spyOn(hostBackgroundJobProbe, 'startedAt').mockImplementation(start);
  vi.spyOn(hostBackgroundJobProbe, 'isAlive').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  paths.releaseScratch(home);
});

it('binds two exact reviewers and keeps the deployment controller separate', async () => {
  const first = await register(241, 'T4424');
  const second = await register(242, 'T4506');
  const deploy = await register(243, '#3368', 'watcher');
  write(entry(241), entry(242, linked), entry(243));
  const before = readFileSync(ledger, 'utf8');
  const observed = await readGovernedRuns(root);
  expect(observed?.summary).toEqual({
    active: 3,
    waiting: 0,
    historical: 0,
    unknown: 0,
    unregistered: 0,
  });
  expect(observed?.runs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        registration: first.id,
        taskId: 'T4424',
        observedHead: main,
        leaseId: entry(241).id,
      }),
      expect.objectContaining({
        registration: second.id,
        taskId: 'T4506',
        observedHead: revision,
        leaseId: entry(242).id,
      }),
      expect.objectContaining({ registration: deploy.id, taskId: null }),
    ]),
  );
  expect(JSON.stringify(observed)).not.toMatch(
    /private|token|secret|T9999|never replay|checkout|session/,
  );
  expect(readFileSync(ledger, 'utf8')).toEqual(before);
});

it('scopes the project without guessing an assignment from a path, title or evidence label', async () => {
  const nested = join(root, 'nested');
  const elsewhere = join(home, 'unrelated');
  mkdirSync(join(nested, '.git'), { recursive: true });
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(root, 'symlink'));
  write(
    { ...entry(242, linked), task: 'T123' },
    entry(243, nested),
    entry(244, elsewhere),
    entry(245, join(root, 'symlink')),
    { ...entry(246), host: 'other-host' },
  );
  expect(await readGovernedRuns(root)).toMatchObject({
    summary: { active: 1, unregistered: 1 },
    runs: [{ taskId: null, registration: null, observedHead: revision }],
  });
  write(entry(244, elsewhere));
  expect(await readGovernedRuns(root)).toBeUndefined();
});

it('excludes a linked checkout declaring a different project, even for a registered PID', async () => {
  await register(241, 'T4424');
  mkdirSync(join(linked, '.cleo'));
  writeFileSync(join(linked, '.cleo', 'project-info.json'), JSON.stringify({ projectId: 'other' }));
  write(entry(241, linked));
  expect(await readGovernedRuns(root)).toBeUndefined();
  writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: 'other' }));
  expect((await readGovernedRuns(root))?.runs).toMatchObject([{ taskId: 'T4424' }]);
});

it('does not label an unrelated job as a checkout gap in a standalone project', async () => {
  git.mockRejectedValue(Error('no git repository'));
  write(entry(241, linked));
  expect(await readGovernedRuns(root)).toBeUndefined();
  mkdirSync(join(root, '.git'));
  expect((await readGovernedRuns(root))?.summary.gaps).toContain('checkouts-unavailable');
});

it('does not adopt siblings of a containing repository', async () => {
  git.mockResolvedValue({
    checkouts: [
      { path: home, head: main },
      { path: linked, head: revision },
    ],
  });
  write(entry(241, linked), entry(242));
  expect((await readGovernedRuns(root))?.runs).toMatchObject([
    { leaseId: entry(242).id, observedHead: null },
  ]);
});

it('follows a pre-admission waiter into the ledger and invalidates changed attempts and revisions', async () => {
  const row = entry(241);
  writeFileSync(
    join(runners, 'waiting.json'),
    JSON.stringify({
      id: '241-' + now + '-waiting',
      pid: 241,
      runnerStart: start(241),
      cwd: root,
      startedAtMs: now,
      heartbeatAtMs: Date.now(),
      waitingReason: 'private',
    }),
  );
  const queued = await readGovernedRuns(root);
  expect(queued?.runs).toMatchObject([{ state: 'waiting', leaseId: null }]);
  write({ ...row, state: 'waiting' });
  const waiting = await readGovernedRuns(root);
  expect(waiting?.runs).toMatchObject([{ state: 'waiting', leaseId: row.id }]);
  write(row);
  const active = await readGovernedRuns(root);
  expect(active?.runs).toMatchObject([{ state: 'active' }]);
  write({ ...row, heartbeatAtMs: Date.now() });
  expect((await readGovernedRuns(root))?.digest).toBe(active?.digest);
  git.mockResolvedValue({ checkouts: [{ path: root, head: revision }] });
  const moved = await readGovernedRuns(root);
  write({ ...row, id: row.id.replace('abcd01', 'abcdef') });
  const replaced = await readGovernedRuns(root);
  expect(new Set([queued, waiting, active, moved, replaced].map((r) => r?.digest)).size).toBe(5);
});

it('never transfers a registration after exit, PID reuse or missing process proof', async () => {
  await register(241, 'T4424');
  write(entry(241));
  vi.mocked(hostBackgroundJobProbe.isAlive).mockReturnValue(false);
  expect((await readGovernedRuns(root))?.runs).toMatchObject([
    { state: 'historical', taskId: null },
  ]);
  vi.mocked(hostBackgroundJobProbe.isAlive).mockReturnValue(true);
  vi.spyOn(hostBackgroundJobProbe, 'startedAt').mockReturnValue('different start');
  expect((await readGovernedRuns(root))?.runs).toMatchObject([
    { state: 'historical', taskId: null },
  ]);
  vi.spyOn(hostBackgroundJobProbe, 'startedAt').mockReturnValue(null);
  expect((await readGovernedRuns(root))?.runs).toMatchObject([{ state: 'unknown', taskId: null }]);
  write();
  expect(await readGovernedRuns(root)).toBeUndefined();
});

it('refuses stale, conflicting or ambiguous attribution', async () => {
  await register(241, 'T4424');
  write({ ...entry(241), heartbeatAtMs: Date.now() - 120000 });
  expect((await readGovernedRuns(root))?.runs).toMatchObject([{ state: 'unknown', taskId: null }]);
  write({ ...entry(241), task: 'T4506' });
  expect((await readGovernedRuns(root))?.runs).toMatchObject([{ taskId: null }]);
  await register(241, 'T4506');
  write(entry(241));
  expect((await readGovernedRuns(root))?.runs).toMatchObject([{ taskId: null }]);
});

it('reports damaged sources as gaps and preserves independent evidence', async () => {
  writeFileSync(join(runners, 'broken.json'), '{');
  writeFileSync(ledger, '{');
  expect((await readGovernedRuns(root))?.summary.gaps).toEqual([
    'admission-incomplete',
    'runners-incomplete',
  ]);
  write(entry(241));
  git.mockRejectedValue(Error('private checkout error'));
  const result = await readGovernedRuns(root);
  expect(result?.summary.gaps).toContain('checkouts-unavailable');
  expect(result?.runs).toMatchObject([{ observedHead: null, state: 'active', taskId: null }]);
  expect(JSON.stringify(result)).not.toContain('private');
});

it('refuses to choose one of two live leases for the same registered runner', async () => {
  await register(241, 'T4424');
  const saved = entry(241);
  write(saved, { ...saved, id: saved.id.replace('abcd01', 'abcdef') });
  const result = await readGovernedRuns(root);
  expect(result?.summary).toMatchObject({ active: 0, unknown: 2, gaps: ['duplicate-runner'] });
  expect(result?.runs.every((r) => r.taskId === null)).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'can match a real local registration and clock format without a new worker',
  async () => {
    vi.mocked(hostBackgroundJobProbe.isAlive).mockRestore();
    const probe = vi.spyOn(hostBackgroundJobProbe, 'startedAt');
    probe.mockRestore();
    const registered = await register(process.pid, 'T4424');
    const { ownProcessStartedAt } = await import('../../resources/slot-holder.js');
    const startedAt = ownProcessStartedAt();
    expect(startedAt).toBeTruthy();
    write({ ...entry(process.pid), startedAt });
    const result = await readGovernedRuns(root);
    expect(result?.runs).toMatchObject([
      { state: 'active', taskId: 'T4424', registration: registered.id },
    ]);
  },
);
