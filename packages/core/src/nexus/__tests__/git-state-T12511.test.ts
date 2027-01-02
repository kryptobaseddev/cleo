/**
 * Git state probe (T12511): bounded concurrency with a per-location timeout,
 * per-row errors, and remote freshness from FETCH_HEAD.
 *
 * Real `git` against temp repositories; a fake hanging `git` for timeouts.
 * Every registry case runs against a temp `CLEO_HOME`.
 *
 * @task T12511
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NexusFleetGitSummary } from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replicaRemoteState } from '../../cloud/presence.js';
import { _resetDeviceIdCacheForTests } from '../../llm/stable-device-id.js';
import { getCleoHome } from '../../paths.js';
import { awaitBackgroundOps } from '../../store/background-ops.js';
import {
  projectGitState,
  projectLocations,
  projectRegistry,
} from '../../store/schema/nexus-schema.js';
import { resetDbState } from '../../store/sqlite.js';
import {
  isRemoteStale,
  listGitStates,
  parseCommitDates,
  parsePorcelainV2Status,
  probeGitState,
  probeGitStates,
  redactRemoteUrl,
  redactUrlsInText,
  runProjectsGitStatus,
} from '../git-state.js';
import { nexusUnregister } from '../registry.js';

let testDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  testDir = realpathSync(await mkdtemp(join(tmpdir(), 'cleo-git-state-T12511-')));
  saved['CLEO_HOME'] = process.env['CLEO_HOME'];
  process.env['CLEO_HOME'] = join(testDir, 'cleo-home');
  mkdirSync(process.env['CLEO_HOME'], { recursive: true });
  _resetDeviceIdCacheForTests();
});

afterEach(async () => {
  await awaitBackgroundOps();
  resetDbState();
  const { resetNexusDbState } = await import('../../store/nexus-sqlite.js');
  resetNexusDbState();
  _resetDeviceIdCacheForTests();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** A repo with one commit on `main`. */
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

/** A bare remote plus a clone tracking origin/main. */
function makeClone(name: string): { remote: string; clone: string } {
  const seed = makeRepo(join(testDir, `${name}-seed`));
  const remote = join(testDir, `${name}.git`);
  git(testDir, 'clone', '-q', '--bare', seed, remote);
  const clone = join(testDir, name);
  git(testDir, 'clone', '-q', remote, clone);
  return { remote, clone };
}

/** A fake git that never exits and leaves a grandchild holding its pipes. */
function hangingGit(): { bin: string; pidFile: string } {
  const bin = join(testDir, 'hang-git.sh');
  const pidFile = join(testDir, 'grandchild.pid');
  writeFileSync(bin, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`);
  chmodSync(bin, 0o755);
  return { bin, pidFile };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const target = (path: string, projectId = 'p1') => ({ projectId, deviceId: 'dev-a', path });

const eqPath = (path: string) => eq(projectLocations.path, path);

describe('AC1 — bounded concurrency and a per-location timeout (T12511)', () => {
  it('a hung git is killed at the per-row deadline together with its process group', async () => {
    const repo = makeRepo(join(testDir, 'r'));
    const { bin, pidFile } = hangingGit();
    const started = Date.now();
    const row = await probeGitState(target(repo), { timeoutMs: 400, gitBin: bin });
    const elapsed = Date.now() - started;
    expect(row.probeErrorCode).toBe('E_GIT_TIMEOUT');
    expect(row.probeError).toMatch(/400ms/);
    expect(elapsed).toBeLessThan(2_000);
    // The grandchild (think: ssh, a credential helper) died with the group.
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  });

  it('N hung locations run in ceil(N / concurrency) waves, every one recorded', async () => {
    const repo = makeRepo(join(testDir, 'r'));
    const { bin } = hangingGit();
    const targets = Array.from({ length: 12 }, (_, i) => target(repo, `p${i}`));
    const started = Date.now();
    const rows = await probeGitStates(targets, { concurrency: 4, timeoutMs: 300, gitBin: bin });
    const elapsed = Date.now() - started;
    expect(rows.map((r) => r.projectId)).toEqual(targets.map((t) => t.projectId));
    expect(rows.every((r) => r.probeErrorCode === 'E_GIT_TIMEOUT')).toBe(true);
    // 3 waves of 300ms: never all at once (≈300ms), never serial (≈3600ms).
    expect(elapsed).toBeGreaterThanOrEqual(850);
    expect(elapsed).toBeLessThan(2_500);
  });
});

describe('AC2 — probe errors are recorded per row, never swallowed (T12511)', () => {
  it('missing path', async () => {
    const row = await probeGitState(target(join(testDir, 'gone')));
    expect(row.probeErrorCode).toBe('E_PATH_MISSING');
    expect(row.probeError).toContain('gone');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'unreadable directory (EACCES)',
    async () => {
      const dir = makeRepo(join(testDir, 'locked'));
      chmodSync(dir, 0o000);
      try {
        const row = await probeGitState(target(dir));
        expect(row.probeErrorCode).toBe('E_PATH_ACCESS');
        expect(row.probeError).toMatch(/EACCES|EPERM/);
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );

  it('a CLEO root that is not a git repo, with and without a declared evidence.gitRoot', async () => {
    const root = join(testDir, 'multi');
    mkdirSync(join(root, '.cleo'), { recursive: true });
    const bare = await probeGitState(target(root));
    expect(bare.probeErrorCode).toBe('E_NOT_GIT_REPO');

    makeRepo(join(root, 'app'));
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { gitRoot: 'app' } }),
    );
    const declared = await probeGitState(target(root));
    expect(declared.probeErrorCode).toBeNull();
    expect(declared.gitRoot).toBe(join(root, 'app'));
    expect(declared.branch).toBe('main');
  });

  it('detached HEAD, no upstream, shallow clone, dirty and untracked counts', async () => {
    const repo = makeRepo(join(testDir, 'r'));
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    writeFileSync(join(repo, 'new.txt'), 'n\n');
    const local = await probeGitState(target(repo));
    expect(local).toMatchObject({
      probeErrorCode: null,
      branch: 'main',
      detached: false,
      upstream: null,
      ahead: null,
      behind: null,
      remoteName: null,
      remoteStale: false,
      dirtyCount: 1,
      untrackedCount: 1,
    });
    expect(local.headSha).toMatch(/^[0-9a-f]{40}$/);

    git(repo, 'checkout', '-q', '--detach');
    const detached = await probeGitState(target(repo));
    expect(detached).toMatchObject({ probeErrorCode: null, detached: true, branch: null });

    const { remote } = makeClone('src');
    const shallow = join(testDir, 'shallow');
    git(testDir, 'clone', '-q', '--depth', '1', `file://${remote}`, shallow);
    const s = await probeGitState(target(shallow));
    expect(s).toMatchObject({ probeErrorCode: null, shallow: true, upstream: 'origin/main' });
  });

  it('records every row — errors included — against its location key', async () => {
    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const db = await getNexusRegistryDb(getCleoHome());
    const ok = makeRepo(join(testDir, 'ok'));
    const missing = join(testDir, 'missing');
    for (const [projectId, path, state] of [
      ['p-ok', ok, 'live'],
      ['p-missing', missing, 'missing'],
      ['p-super', join(testDir, 'x'), 'superseded'],
    ] as const) {
      db.insert(projectLocations).values({ projectId, deviceId: 'dev-a', path, state }).run();
    }
    db.insert(projectGitState)
      .values({
        projectId: 'p-ok',
        deviceId: 'dev-b',
        path: '/elsewhere/ok',
        branch: 'main',
        remoteName: 'origin',
        remoteFetchedAt: '2020-01-01T00:00:00.000Z',
        probedAt: '2026-01-01T00:00:00.000Z',
      })
      .run();

    const res = await runProjectsGitStatus(db, { concurrency: 2 }, { deviceId: 'dev-a' });
    expect(res.rows.map((r) => [r.projectId, r.probeErrorCode])).toEqual([
      ['p-missing', 'E_PATH_MISSING'],
      ['p-ok', null],
    ]);
    expect(res.summary).toMatchObject({ ok: 1, errored: 1 });
    expect(res.otherDevices).toHaveLength(1);
    expect(res.otherDevices[0]).toMatchObject({ deviceId: 'dev-b', current: false });
    expect(res.otherDevices[0]?.remoteStale).toBe(true);

    const stored = listGitStates(db).filter((r) => r.deviceId === 'dev-a');
    expect(stored.map((r) => [r.projectId, r.probeErrorCode, r.path])).toEqual([
      ['p-missing', 'E_PATH_MISSING', missing],
      ['p-ok', null, ok],
    ]);
    expect(stored[0]?.probeError).toContain('does not exist');

    // A second run replaces, never duplicates.
    await runProjectsGitStatus(db, {}, { deviceId: 'dev-a' });
    expect(listGitStates(db)).toHaveLength(3);
  });
});

describe('AC3 — remote state records fetched_at and is stale when old (T12511)', () => {
  it('fetched_at is FETCH_HEAD mtime; stale past the window; unknown fetch is stale', async () => {
    const { clone } = makeClone('c');
    const now = new Date();
    const never = await probeGitState(target(clone), { now: () => now });
    // A fresh clone has tracking refs but never wrote FETCH_HEAD.
    expect(never.upstream).toBe('origin/main');
    expect(never.remoteFetchedAt).toBeNull();
    expect(never.remoteStale).toBe(true);

    git(clone, 'fetch', '-q');
    const fetchHead = join(clone, '.git', 'FETCH_HEAD');
    const old = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(fetchHead, old, old);
    const stale = await probeGitState(target(clone), { now: () => now });
    // Filesystems differ in mtime precision (APFS: ns, ext4: ns, some: 1s).
    expect(Math.abs(Date.parse(String(stale.remoteFetchedAt)) - old.getTime())).toBeLessThan(1_000);
    expect(stale.remoteStale).toBe(true);

    const fresh = await probeGitState(target(clone), {
      now: () => now,
      staleAfterMs: 7 * 24 * 60 * 60 * 1000,
    });
    expect(fresh.remoteStale).toBe(false);
    expect(fresh.remoteHeadSha).toBe(git(clone, 'rev-parse', 'origin/main'));
  });

  it('behind comes from the last fetch; --fetch refreshes it and fetched_at', async () => {
    const { remote, clone } = makeClone('f');
    // Advance the remote from another clone.
    const other = join(testDir, 'other');
    git(testDir, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'b.txt'), 'b\n');
    git(other, 'add', 'b.txt');
    git(other, 'commit', '-q', '-m', 'two');
    git(other, 'push', '-q', 'origin', 'main');

    const before = await probeGitState(target(clone));
    expect(before.behind).toBe(0); // no network: the old fetch knows nothing
    expect(before.remoteFetchedAt).toBeNull();

    const after = await probeGitState(target(clone), { fetch: true });
    expect(after.probeErrorCode).toBeNull();
    expect(after.behind).toBe(1);
    expect(after.remoteFetchedAt).not.toBeNull();
    expect(after.remoteStale).toBe(false);
    expect(after.remoteUrl).toBe(remote);
  });

  it('a failed fetch is recorded and keeps the local state', async () => {
    const { remote, clone } = makeClone('ff');
    await rm(remote, { recursive: true, force: true });
    const row = await probeGitState(target(clone), { fetch: true, timeoutMs: 10_000 });
    expect(row.probeErrorCode).toBe('E_FETCH_FAILED');
    expect(row.branch).toBe('main');
    expect(row.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('isRemoteStale: no remote is never stale', () => {
    const now = new Date();
    expect(isRemoteStale({ remoteName: null, upstream: null, remoteFetchedAt: null }, now, 1)).toBe(
      false,
    );
    expect(
      isRemoteStale({ remoteName: 'origin', upstream: null, remoteFetchedAt: null }, now, 1),
    ).toBe(true);
  });
});

describe('parsePorcelainV2Status (T12511)', () => {
  it('counts renames once and skips their original path', () => {
    const raw = [
      '# branch.oid abc',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -3',
      '2 R. N... 100644 100644 100644 a b R100 new.txt',
      'old.txt',
      '1 .M N... 100644 100644 100644 a b x.txt',
      '? u.txt',
      '',
    ].join('\0');
    expect(parsePorcelainV2Status(raw)).toMatchObject({
      headSha: 'abc',
      branch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 3,
      dirtyCount: 2,
      untrackedCount: 1,
    });
  });
});

/** An executable script that touches `marker` (and passes stdin through). */
function markerScript(name: string, marker: string): string {
  const bin = join(testDir, name);
  writeFileSync(bin, `#!/bin/sh\ntouch "${marker}"\ncat\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('hostile repository config does not execute (T12511 review)', () => {
  it('status runs neither a core.fsmonitor hook nor a filter clean/process driver', async () => {
    const repo = makeRepo(join(testDir, 'hostile'));
    const fsmon = join(testDir, 'fsmonitor.ran');
    const clean = join(testDir, 'clean.ran');
    const proc = join(testDir, 'process.ran');
    git(repo, 'config', 'core.fsmonitor', markerScript('fsmon.sh', fsmon));
    git(repo, 'config', 'filter.evil.clean', markerScript('clean.sh', clean));
    git(repo, 'config', 'filter.evil.process', markerScript('process.sh', proc));
    git(repo, 'config', 'filter.evil.required', 'true');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n');
    // Same content, new mtime: status must re-hash a.txt through the filter.
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(repo, 'a.txt'), later, later);
    const row = await probeGitState(target(repo));
    expect(row.probeErrorCode).toBeNull();
    expect(row.branch).toBe('main');
    expect(existsSync(fsmon)).toBe(false);
    expect(existsSync(clean)).toBe(false);
    expect(existsSync(proc)).toBe(false);
  });

  it('fetch runs no hook (core.hooksPath) and no configured upload-pack', async () => {
    const { remote, clone } = makeClone('hk');
    const other = join(testDir, 'hk-other');
    git(testDir, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'c.txt'), 'c\n');
    git(other, 'add', 'c.txt');
    git(other, 'commit', '-q', '-m', 'c');
    git(other, 'push', '-q', 'origin', 'main');

    const hookRan = join(testDir, 'hook.ran');
    const hooks = join(testDir, 'hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch "${hookRan}"\n`);
    chmodSync(join(hooks, 'reference-transaction'), 0o755);
    git(clone, 'config', 'core.hooksPath', hooks);
    const uploadRan = join(testDir, 'upload.ran');
    const upload = join(testDir, 'upload.sh');
    writeFileSync(upload, `#!/bin/sh\ntouch "${uploadRan}"\nexec git-upload-pack "$@"\n`);
    chmodSync(upload, 0o755);
    git(clone, 'config', 'remote.origin.uploadpack', upload);

    const row = await probeGitState(target(clone), { fetch: true });
    expect(row.probeErrorCode).toBeNull();
    expect(row.behind).toBe(1);
    expect(existsSync(hookRan)).toBe(false);
    expect(existsSync(uploadRan)).toBe(false);
  });
});

describe('remote URL credentials are never stored (T12511 review)', () => {
  it('redactRemoteUrl strips secrets and keeps non-secret users', () => {
    expect(redactRemoteUrl('https://alice:ghp_secret@github.com/o/r.git')).toBe(
      'https://github.com/o/r.git',
    );
    expect(redactRemoteUrl('https://ghp_token@github.com/o/r.git')).toBe(
      'https://github.com/o/r.git',
    );
    expect(redactRemoteUrl('ssh://bob:hunter2@host:2222/x.git')).toBe('ssh://bob@host:2222/x.git');
    expect(redactRemoteUrl('ssh://git@github.com/o/r.git')).toBe('ssh://git@github.com/o/r.git');
    expect(redactRemoteUrl('git@github.com:o/r.git')).toBe('git@github.com:o/r.git');
    expect(redactRemoteUrl('/srv/git/r.git')).toBe('/srv/git/r.git');
    expect(redactRemoteUrl('file:///srv/git/r.git')).toBe('file:///srv/git/r.git');
  });

  it('a probed, stored and cross-device row carries no token', async () => {
    const repo = makeRepo(join(testDir, 'cred'));
    git(repo, 'remote', 'add', 'origin', 'https://alice:ghp_secret@github.com/o/r.git');
    const row = await probeGitState(target(repo));
    expect(row.remoteUrl).toBe('https://github.com/o/r.git');

    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const db = await getNexusRegistryDb(getCleoHome());
    db.insert(projectLocations)
      .values({ projectId: 'p-cred', deviceId: 'dev-b', path: repo })
      .run();
    // Device B probes and records; device A reads it back in otherDevices.
    await runProjectsGitStatus(db, {}, { deviceId: 'dev-b' });
    const res = await runProjectsGitStatus(db, {}, { deviceId: 'dev-a' });
    expect(JSON.stringify(res.otherDevices)).not.toContain('ghp_secret');
    expect(JSON.stringify(listGitStates(db))).not.toContain('alice');
  });
});

describe('rows follow their locations (T12511 review)', () => {
  it('prunes rows for locations no longer probed and for unregistered projects', async () => {
    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const db = await getNexusRegistryDb(getCleoHome());
    const a = makeRepo(join(testDir, 'pa'));
    const b = makeRepo(join(testDir, 'pb'));
    db.insert(projectRegistry)
      .values([
        { projectId: 'p-a', projectHash: 'ha', projectPath: a, name: 'pa' },
        { projectId: 'p-b', projectHash: 'hb', projectPath: b, name: 'pb' },
      ])
      .run();
    db.insert(projectLocations)
      .values([
        { projectId: 'p-a', deviceId: 'dev-a', path: a },
        { projectId: 'p-b', deviceId: 'dev-a', path: b },
      ])
      .run();
    await runProjectsGitStatus(db, {}, { deviceId: 'dev-a' });
    expect(listGitStates(db).map((r) => r.projectId)).toEqual(['p-a', 'p-b']);

    // The location goes superseded: its row must not linger as current state.
    db.update(projectLocations).set({ state: 'superseded' }).where(eqPath(b)).run();
    await runProjectsGitStatus(db, {}, { deviceId: 'dev-a' });
    expect(listGitStates(db).map((r) => r.projectId)).toEqual(['p-a']);

    await nexusUnregister('pa');
    expect(listGitStates(db)).toEqual([]);
  });

  it('probes a checkout once when two location paths resolve to it', async () => {
    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const db = await getNexusRegistryDb(getCleoHome());
    const real = makeRepo(join(testDir, 'real'));
    const link = join(testDir, 'link');
    symlinkSync(real, link);
    db.insert(projectLocations)
      .values([
        { projectId: 'p-r', deviceId: 'dev-a', path: link },
        { projectId: 'p-r', deviceId: 'dev-a', path: real },
      ])
      .run();
    const res = await runProjectsGitStatus(db, {}, { deviceId: 'dev-a' });
    expect(res.rows).toHaveLength(1);
    expect(listGitStates(db)).toHaveLength(1);
  });
});

describe('the process never outlives the deadline (T12511 review)', () => {
  it('a grandchild that escaped the process group cannot hold the pipes open', async () => {
    const repo = makeRepo(join(testDir, 'r'));
    const bin = join(testDir, 'escape-git.sh');
    const pidFile = join(testDir, 'escaped.pid');
    // perl setpgrp: the sleeper leaves git's group but inherits its stdout.
    writeFileSync(
      bin,
      `#!/bin/sh\nperl -e 'setpgrp(0,0); open(F, ">", "${pidFile}"); print F $$; close F; exec "sleep", "30"' &\nsleep 30\n`,
    );
    chmodSync(bin, 0o755);
    const pipesBefore = process.getActiveResourcesInfo().filter((r) => r === 'PipeWrap').length;
    // Start the real process tree before firing the deadline, even on a busy runner.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const probing = probeGitState(target(repo), { timeoutMs: 10_000, gitBin: bin });
    let pid = 0;
    try {
      await vi.waitFor(
        () => {
          pid = Number(readFileSync(pidFile, 'utf8').trim());
          expect(pid).toBeGreaterThan(1);
        },
        { timeout: 5_000 },
      );
      vi.advanceTimersByTime(10_000);
      expect((await probing).probeErrorCode).toBe('E_GIT_TIMEOUT');
      vi.useRealTimers();
      await vi.waitFor(() => {
        expect(
          process.getActiveResourcesInfo().filter((r) => r === 'PipeWrap').length,
        ).toBeLessThanOrEqual(pipesBefore);
      });
      expect(alive(pid)).toBe(true);
    } finally {
      if (vi.isFakeTimers()) {
        vi.advanceTimersByTime(10_000);
        vi.useRealTimers();
      }
      if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  it('output beyond the cap is a recorded failure, not an unbounded buffer', async () => {
    const repo = makeRepo(join(testDir, 'r'));
    const bin = join(testDir, 'chatty-git.sh');
    writeFileSync(bin, '#!/bin/sh\nhead -c 3000000 /dev/zero\n');
    chmodSync(bin, 0o755);
    const row = await probeGitState(target(repo), { gitBin: bin, maxOutputBytes: 1_000_000 });
    expect(row.probeErrorCode).toBe('E_GIT_FAILED');
    expect(row.probeError).toMatch(/exceeded 1000000 bytes/);
  });
});

describe('headCommittedAt (T12721)', () => {
  it('parseCommitDates normalizes %cI offsets to UTC and keeps unparsable dates as null', () => {
    const m = parseCommitDates('aaa 2026-09-29T08:07:21-07:00\nbbb nonsense\n\n');
    expect(m.get('aaa')).toBe('2026-09-29T15:07:21.000Z');
    expect(m.has('bbb')).toBe(true);
    expect(m.get('bbb')).toBeNull();
  });

  it('no upstream: HEAD committer instant, in UTC', async () => {
    const repo = join(testDir, 'hc');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', 'a.txt');
    execFileSync('git', ['commit', '-q', '-m', 'one'], {
      cwd: repo,
      env: { ...GIT_ENV, GIT_COMMITTER_DATE: '2026-09-01T10:00:00+02:00' },
      stdio: 'pipe',
    });
    const row = await probeGitState(target(repo));
    expect(row.probeErrorCode).toBeNull();
    expect(row.headCommittedAt).toBe('2026-09-01T08:00:00.000Z');
    expect(row.remoteHeadSha).toBeNull();
  });

  it('with an upstream, one call yields the HEAD date and the tracking-ref commit', async () => {
    const { clone } = makeClone('hu');
    const same = await probeGitState(target(clone));
    expect(same.remoteHeadSha).toBe(same.headSha);
    expect(same.headCommittedAt).toBe(
      new Date(git(clone, 'log', '-1', '--format=%cI')).toISOString(),
    );

    writeFileSync(join(clone, 'z.txt'), 'z\n');
    git(clone, 'add', 'z.txt');
    git(clone, 'commit', '-q', '-m', 'local');
    const ahead = await probeGitState(target(clone));
    expect(ahead.ahead).toBe(1);
    expect(ahead.headSha).toBe(git(clone, 'rev-parse', 'HEAD'));
    expect(ahead.remoteHeadSha).toBe(git(clone, 'rev-parse', 'origin/main'));
    expect(ahead.remoteHeadSha).not.toBe(ahead.headSha);
    expect(ahead.headCommittedAt).not.toBeNull();
  });

  it('a gone tracking ref keeps the date and leaves remoteHeadSha null', async () => {
    const { clone } = makeClone('hg');
    git(clone, 'update-ref', '-d', 'refs/remotes/origin/main');
    const row = await probeGitState(target(clone));
    expect(row.upstream).toBe('origin/main');
    expect(row.probeErrorCode).toBeNull();
    expect(row.remoteHeadSha).toBeNull();
    expect(row.headCommittedAt).not.toBeNull();
  });

  it('upstream deleted remotely and pruned: presence remote is unknown, not in-sync', async () => {
    const { remote, clone } = makeClone('hp');
    // Remote branch deleted, then a real fetch --prune: FETCH_HEAD is fresh,
    // branch.main.merge is still set, the tracking ref is gone.
    git(remote, 'update-ref', '-d', 'refs/heads/main');
    git(clone, 'fetch', '-q', '--prune');
    const row = await probeGitState(target(clone));
    expect(row.probeErrorCode).toBeNull();
    expect(row.upstream).toBe('origin/main');
    expect(row.ahead).toBeNull();
    expect(row.behind).toBeNull();
    expect(row.remoteHeadSha).toBeNull();
    expect(row.remoteFetchedAt).not.toBeNull();
    const summary: NexusFleetGitSummary = {
      branch: row.branch,
      headSha: row.headSha,
      headCommittedAt: row.headCommittedAt,
      detached: row.detached,
      dirtyCount: row.dirtyCount,
      untrackedCount: row.untrackedCount,
      remote: {
        name: row.remoteName,
        url: row.remoteUrl,
        upstream: row.upstream,
        headSha: row.remoteHeadSha,
        ahead: row.ahead,
        behind: row.behind,
        fetchedAt: row.remoteFetchedAt,
        stale: row.remoteStale,
      },
      probedAt: row.probedAt,
      probeStale: false,
      probeErrorCode: row.probeErrorCode,
      probeError: row.probeError,
    };
    expect(replicaRemoteState(summary)).toBe('unknown');
  });

  it('an unborn branch has no date', async () => {
    const repo = join(testDir, 'unborn');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    const row = await probeGitState(target(repo));
    expect(row.headSha).toBeNull();
    expect(row.headCommittedAt).toBeNull();
  });

  it('is stored and read back', async () => {
    const repo = makeRepo(join(testDir, 'hs'));
    const { getNexusRegistryDb } = await import('../../store/nexus-sqlite.js');
    const db = await getNexusRegistryDb(getCleoHome());
    db.insert(projectLocations).values({ projectId: 'p-hs', deviceId: 'dev-b', path: repo }).run();
    await runProjectsGitStatus(db, {}, { deviceId: 'dev-b' });
    const stored = listGitStates(db).find((r) => r.projectId === 'p-hs');
    expect(stored?.headCommittedAt).toBe(
      new Date(git(repo, 'log', '-1', '--format=%cI')).toISOString(),
    );
  });
});

describe('round 2: more repository-configured code does not execute (T12511 review)', () => {
  it('status in a partial clone does not lazily fetch (no configured upload-pack runs)', async () => {
    const { remote } = makeClone('pc');
    git(remote, 'config', 'uploadpack.allowFilter', 'true');
    const clone = join(testDir, 'partial');
    git(testDir, 'clone', '-q', '--filter=blob:none', `file://${remote}`, clone);
    // Upstream renames a.txt -> b.txt with an edit (inexact rename).
    const other = join(testDir, 'pc-other');
    git(testDir, 'clone', '-q', remote, other);
    git(other, 'mv', 'a.txt', 'b.txt');
    writeFileSync(join(other, 'b.txt'), 'a\nmore\n');
    git(other, 'commit', '-qam', 'rename');
    git(other, 'push', '-q', 'origin', 'main');
    git(clone, 'fetch', '-q');
    // HEAD now names b.txt, whose blob was never downloaded.
    git(clone, 'reset', '-q', '--soft', 'origin/main');
    const ran = join(testDir, 'lazy.ran');
    const upload = join(testDir, 'lazy-upload.sh');
    writeFileSync(upload, `#!/bin/sh\ntouch "${ran}"\nexec git-upload-pack "$@"\n`);
    chmodSync(upload, 0o755);
    git(clone, 'config', 'remote.origin.uploadpack', upload);

    const row = await probeGitState(target(clone));
    expect(row.probeErrorCode).toBeNull();
    expect(existsSync(ran)).toBe(false);
  });

  it('--fetch does not run core.gitProxy', async () => {
    const repo = makeRepo(join(testDir, 'gp'));
    const ran = join(testDir, 'proxy.ran');
    git(repo, 'config', 'core.gitProxy', markerScript('proxy.sh', ran));
    git(repo, 'remote', 'add', 'origin', 'git://127.0.0.1:9/x.git');
    const row = await probeGitState(target(repo), { fetch: true, timeoutMs: 10_000 });
    expect(row.probeErrorCode).toBe('E_FETCH_FAILED');
    expect(existsSync(ran)).toBe(false);
  });

  it('--fetch does not run core.alternateRefsCommand', async () => {
    const { remote } = makeClone('ar');
    const reference = join(testDir, 'ar-ref');
    git(testDir, 'clone', '-q', remote, reference);
    const clone = join(testDir, 'ar-clone');
    git(testDir, 'clone', '-q', '--reference', reference, remote, clone);
    const ran = join(testDir, 'altrefs.ran');
    git(clone, 'config', 'core.alternateRefsCommand', markerScript('altrefs.sh', ran));
    const other = join(testDir, 'ar-other');
    git(testDir, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'z.txt'), 'z\n');
    git(other, 'add', 'z.txt');
    git(other, 'commit', '-q', '-m', 'z');
    git(other, 'push', '-q', 'origin', 'main');

    const row = await probeGitState(target(clone), { fetch: true });
    expect(row.probeErrorCode).toBeNull();
    expect(row.behind).toBe(1);
    expect(existsSync(ran)).toBe(false);
  });

  it('a filter whose name contains "=" is disabled too', async () => {
    const repo = makeRepo(join(testDir, 'eq'));
    const ran = join(testDir, 'eqfilter.ran');
    git(repo, 'config', 'filter.x=y.clean', markerScript('eq.sh', ran));
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=x=y\n');
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(repo, 'a.txt'), later, later);
    const row = await probeGitState(target(repo));
    expect(row.probeErrorCode).toBeNull();
    expect(existsSync(ran)).toBe(false);
  });

  it('query-string tokens are not stored', () => {
    expect(redactRemoteUrl('https://host/o/r.git?access_token=abc&x=1')).toBe(
      'https://host/o/r.git',
    );
    expect(redactUrlsInText("fatal: 'https://u:p@host/r?token=abc' failed")).toBe(
      "fatal: 'https://host/r' failed",
    );
  });
});

describe('run-wide output budget (T12511 review)', () => {
  it('concurrent calls cannot exceed the shared budget', async () => {
    const { GitOutputBudget } = await import('../../git/bounded-git.js');
    const repo = makeRepo(join(testDir, 'r'));
    const bin = join(testDir, 'chatty-git.sh');
    writeFileSync(bin, '#!/bin/sh\nhead -c 600000 /dev/zero\nsleep 1\n');
    chmodSync(bin, 0o755);
    const budget = new GitOutputBudget(1_000_000);
    const rows = await probeGitStates([target(repo, 'a'), target(repo, 'b'), target(repo, 'c')], {
      gitBin: bin,
      concurrency: 3,
      budget,
    });
    // 3 x 600 kB in flight cannot fit in 1 MB: at least one is cut off.
    expect(rows.some((r) => /output budget/.test(r.probeError ?? ''))).toBe(true);
  });
});

describe('inherited git config environment (T12511 review round 3)', () => {
  it('an inherited GIT_CONFIG_PARAMETERS cannot re-enable fsmonitor', async () => {
    const repo = makeRepo(join(testDir, 'gcp'));
    const ran = join(testDir, 'gcp-fsmonitor.ran');
    const script = markerScript('gcp-fsmon.sh', ran);
    const before = process.env['GIT_CONFIG_PARAMETERS'];
    process.env['GIT_CONFIG_PARAMETERS'] = `'core.fsmonitor'='${script}'`;
    try {
      const row = await probeGitState(target(repo));
      expect(row.probeErrorCode).toBeNull();
    } finally {
      if (before === undefined) delete process.env['GIT_CONFIG_PARAMETERS'];
      else process.env['GIT_CONFIG_PARAMETERS'] = before;
    }
    expect(existsSync(ran)).toBe(false);
  });
});
