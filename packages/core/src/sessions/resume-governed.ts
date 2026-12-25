/**
 * Passive project view of local governed runs, independent of Orca.
 * @packageDocumentation
 */
import { hash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { LEDGER_HEARTBEAT_STALE_MS, readRecoveryLedger } from '../resources/admission-ledger.js';
import { JOB_STALE_MS, readRecoveryRuns } from '../resources/run-admission.js';
import { hostBackgroundJobProbe, listBackgroundJobs } from './background-jobs.js';
import { readResumeCheckouts } from './resume-git.js';

/** A directory can scope evidence to a checkout. It can never establish a task. */
function checkoutOf(cwd: string, checkouts: Map<string, string | null>) {
  if (!isAbsolute(cwd)) return;
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    // A removed checkout cannot authenticate the previous occupant.
    return;
  }
  for (;;) {
    if (checkouts.has(dir)) return dir;
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, '.cleo'))) return;
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

/**
 * Observe physical runners and waiters. An admission is evidence about the
 * runner only. It does not prove a successful launch, report or task exit.
 * A task requires an independent local worker registration with the same
 * start identity. Never return command lines, owner labels, paths or nonces.
 * @param root - Owning project directory.
 * @param snapshot - Use the same registrations as the harness job list when present.
 * @returns Local evidence and a stable digest for the retaining board.
 * @internal
 */
export async function readGovernedRuns(
  root: string,
  snapshot?: ReturnType<typeof listBackgroundJobs>,
) {
  const gaps = new Set<string>();
  const ledger = (() => {
    try {
      return readRecoveryLedger();
    } catch {
      return { entries: [], incomplete: true };
    }
  })();
  const registry = (() => {
    try {
      return readRecoveryRuns();
    } catch {
      return { jobs: [], incomplete: true };
    }
  })();
  if (ledger.incomplete) gaps.add('admission-incomplete');
  if (registry.incomplete) gaps.add('runners-incomplete');
  const leases = ledger.entries.filter((e) => e.host === hostname() && e.label.startsWith('run:'));
  const leased = new Set(leases.map((e) => JSON.stringify([e.pid, e.startedAt, e.cwd])));
  const candidates = leases.map((e) => ({
    id: e.id,
    pid: e.pid,
    cwd: e.cwd,
    start: e.startedAt,
    task: e.task,
    beat: e.heartbeatAtMs,
    ttl: LEDGER_HEARTBEAT_STALE_MS,
    state: e.state,
    lease: true,
  }));
  for (const job of registry.jobs) {
    // A waiter may already have joined the ledger. Never deduplicate by PID alone.
    const start =
      typeof job.runnerStart === 'string' ? job.runnerStart.trim().replace(/\s+/g, ' ') : null;
    if (start && leased.has(JSON.stringify([job.pid, start, job.cwd]))) continue;
    candidates.push({
      id: job.id,
      pid: job.pid,
      cwd: job.cwd,
      start,
      task: undefined,
      beat: job.heartbeatAtMs,
      ttl: JOB_STALE_MS,
      state: job.waitingReason === undefined ? 'admitted' : 'waiting',
      lease: false,
    });
  }
  if (!candidates.length && !gaps.size) return;
  let here: string;
  try {
    here = realpathSync(root);
  } catch {
    return {
      summary: {
        active: 0,
        waiting: 0,
        historical: 0,
        unknown: 0,
        unregistered: 0,
        gaps: ['project-unavailable'],
      },
      runs: [],
      digest: null,
      reusable: false,
    };
  }
  const checkouts = new Map<string, string | null>([[here, null]]);
  const project = readDeclaredProjectIdentity(root)?.projectId;
  try {
    const { checkouts: trees } = await readResumeCheckouts(root);
    const paths = trees.flatMap((tree) => {
      try {
        return [{ path: realpathSync(tree.path), head: tree.head }];
      } catch {
        return [];
      }
    });
    if (paths.some((t) => t.path === here)) {
      for (const { path, head } of paths) {
        checkouts.set(path, head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) ? head : null);
      }
    }
  } catch {
    // Still surface work in the exact project when Git is unavailable.
    gaps.add('checkouts-unavailable');
  }
  // Large projects may have hundreds of linked trees. Only inspect the
  // identity of a checkout that actually contains a candidate runner.
  const checked = new Map<string, boolean>([[here, true]]);
  const scoped = candidates.flatMap((entry) => {
    if (typeof entry.cwd !== 'string' || !isAbsolute(entry.cwd)) {
      gaps.add('run-scope-unknown');
      return [];
    }
    const path = checkoutOf(entry.cwd, checkouts);
    if (!path) return [];
    if (!checked.has(path)) {
      const declared = readDeclaredProjectIdentity(path)?.projectId;
      checked.set(path, !declared || declared === project);
    }
    return checked.get(path) ? [{ entry, path }] : [];
  });
  if (!scoped.length && !existsSync(join(here, '.git'))) gaps.delete('checkouts-unavailable');
  if (!scoped.length && !gaps.size) return;
  const jobs = await (snapshot ?? listBackgroundJobs(root)).catch(() => {
    gaps.add('registrations-unavailable');
    return [];
  });
  const now = Date.now();
  const identities = new Set<string>();
  const duplicate = new Set<string>();
  for (const { entry } of scoped) {
    const key = JSON.stringify([entry.pid, entry.start]);
    if (identities.has(key)) duplicate.add(key);
    identities.add(key);
  }
  if (duplicate.size) gaps.add('duplicate-runner');
  const runs = scoped
    .map(({ entry: e, path }) => {
      const start = hostBackgroundJobProbe.startedAt?.(e.pid);
      const alive = hostBackgroundJobProbe.isAlive(e.pid);
      const same = !!start && start === e.start;
      const fresh = Math.abs(now - e.beat) <= e.ttl;
      const state = duplicate.has(JSON.stringify([e.pid, e.start]))
        ? 'unknown'
        : alive === false || (start && e.start && !same)
          ? 'historical'
          : !same || alive !== true || !fresh
            ? 'unknown'
            : e.state === 'waiting'
              ? 'waiting'
              : e.lease
                ? 'active'
                : 'unknown';
      const head = checkouts.get(path) ?? null;
      const exact = jobs.filter(
        (j) => j.pid === e.pid && j.pidStart === e.start && j.state === 'running',
      );
      const registration = exact.length === 1 ? exact[0] : undefined;
      const observed = state === 'active' || state === 'waiting';
      const matches =
        observed &&
        !!registration &&
        typeof registration.id === 'string' &&
        /^job_[a-f0-9]{8}$/.test(registration.id) &&
        (!registration.remoteId || registration.remoteId === e.id) &&
        (!e.task || e.task === registration.target);
      const task =
        matches &&
        registration.kind === 'worker' &&
        typeof registration.target === 'string' &&
        /^T\d+$/.test(registration.target)
          ? registration.target
          : null;
      const leaseId =
        e.lease && /^\d+-\d+-[a-f0-9]{6}$/.test(e.id) && e.id.startsWith(String(e.pid) + '-')
          ? e.id
          : null;
      // A replaced checkout, runner or reservation must change the snapshot,
      // even if the counts, displayed task and revision remain identical.
      const attempt = hash(
        'sha256',
        JSON.stringify([here, path, e.id, e.pid, e.start]),
        'base64url',
      );
      return {
        attempt,
        leaseId,
        state,
        observedHead: head,
        registration: matches ? registration.id : null,
        taskId: task,
      };
    })
    .sort((a, b) => a.attempt.localeCompare(b.attempt));
  const summary = {
    active: runs.filter((r) => r.state === 'active').length,
    waiting: runs.filter((r) => r.state === 'waiting').length,
    historical: runs.filter((r) => r.state === 'historical').length,
    unknown: runs.filter((r) => r.state === 'unknown').length,
    unregistered: runs.filter((r) => !r.registration && r.state !== 'historical').length,
    ...(gaps.size && { gaps: [...gaps] }),
  };
  return {
    summary,
    runs,
    reusable:
      !gaps.size &&
      !summary.unknown &&
      !summary.unregistered &&
      runs.every((r) => r.state === 'historical' || r.observedHead !== null),
    digest: hash('sha256', JSON.stringify([here, project, summary, runs]), 'base64url'),
  };
}
