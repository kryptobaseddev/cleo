/**
 * The lease store's lock (T14805): a lease is changed under a lock, so a heartbeat, the
 * process probe and a spawn finishing never overwrite each other's fields from a stale copy.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AgentSessionLease,
  liveAgentLeases,
  renewAgentLeasesForSession,
  setAgentLeaseProcess,
  updateAgentLease,
  withFileLock,
  writeAgentLease,
} from '../agent-lease.js';

describe('agent lease updates (T14805)', () => {
  let home: string;
  let prev: string | undefined;
  const lease = (over: Partial<AgentSessionLease> = {}): AgentSessionLease => ({
    id: 'l1',
    taskId: 'T1',
    projectRoot: tmpdir(),
    sessionId: 'ses_1',
    takenAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    ...over,
  });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'lease-home-'));
    prev = process.env['CLEO_HOME'];
    process.env['CLEO_HOME'] = home;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env['CLEO_HOME'];
    else process.env['CLEO_HOME'] = prev;
    rmSync(home, { recursive: true, force: true });
  });

  it("a renewal and a process probe each keep the other's field", () => {
    writeAgentLease(lease());
    setAgentLeaseProcess('l1', { pid: 5, pgid: 5, procStartedAtMs: 1 });
    renewAgentLeasesForSession('ses_1', Date.now() + 120_000);
    const [l] = liveAgentLeases();
    expect(l).toMatchObject({ pid: 5, pgid: 5, procStartedAtMs: 1, procProbed: true });
    expect(l?.expiresAtMs).toBeGreaterThan(Date.now() + 100_000);
  });

  it('does not recreate a lease that was released meanwhile', () => {
    expect(updateAgentLease('gone', (c) => ({ ...c, pid: 1 }))).toBeNull();
    expect(liveAgentLeases()).toEqual([]);
  });

  it('sees the current file, not a stale copy, inside the lock', () => {
    writeAgentLease(lease());
    const stale = liveAgentLeases()[0] as AgentSessionLease;
    updateAgentLease('l1', (c) => ({ ...c, pid: 9 }));
    const next = updateAgentLease('l1', (c) => ({ ...c, sessionId: 'ses_2' }));
    expect(next).toMatchObject({ pid: 9, sessionId: 'ses_2' });
    expect(stale.pid).toBeUndefined();
  });

  it('leaves the lock file out of the lease list', () => {
    writeAgentLease(lease());
    expect(liveAgentLeases()).toHaveLength(1);
  });

  it('20 processes updating one lease each keep their own field', async () => {
    writeAgentLease(lease({ id: 'shared' }));
    // A child process per updater, each changing its own counter under the lease lock.
    // The copy runs alone, so its own-package imports, which the lock never calls, go.
    const lockSource = join(home, 'lock.mjs');
    const { stripTypeScriptTypes } = await import('node:module');
    writeFileSync(
      lockSource,
      stripTypeScriptTypes(
        readFileSync(new URL('../agent-lease.ts', import.meta.url), 'utf8'),
      )
        .replace(
          "import { getCleoHome } from '@cleocode/paths';",
          "const getCleoHome = () => '/nonexistent';",
        )
        .replace(/^import .* from '\.\..*;$/gm, ''),
    );
    const leaseFile = join(home, 'locks', 'resource-agent-session', 'leases', 'shared.json');
    const script = join(home, 'child.mjs');
    writeFileSync(
      script,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "import { withFileLock } from './lock.mjs';",
        'const [, , file, n] = process.argv;',
        "withFileLock(file + '.lock', () => {",
        "  const l = JSON.parse(readFileSync(file, 'utf8'));",
        '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);',
        "  l['f' + n] = true;",
        '  writeFileSync(file, JSON.stringify(l));',
        '}, { waitMs: 10000, staleMs: 5000 });',
      ].join('\n'),
    );
    await Promise.all(
      Array.from(
        { length: 20 },
        (_, n) =>
          new Promise<void>((resolve, reject) => {
            const c = spawn(process.execPath, [script, leaseFile, String(n)], { stdio: 'inherit' });
            c.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('child ' + code))));
          }),
      ),
    );
    const final = JSON.parse(readFileSync(leaseFile, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(final).filter((k) => /^f\d+$/.test(k))).toHaveLength(20);
  }, 30_000);
});

describe('withFileLock (T14805)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const opts = { waitMs: 300, staleMs: 1_000 };

  it('refuses a second taker while the first holds it, with a timeout code', () => {
    const lock = join(dir, 'x.lock');
    withFileLock(
      lock,
      () => {
        let code: string | undefined;
        try {
          withFileLock(lock, () => undefined, opts);
        } catch (err) {
          code = (err as NodeJS.ErrnoException).code;
        }
        expect(code).toBe('E_LOCK_TIMEOUT');
      },
      opts,
    );
  });

  it('takes over a stale lock once, and a stale takeover guard too', () => {
    const lock = join(dir, 'y.lock');
    writeFileSync(lock, 'crashed');
    writeFileSync(lock + '.takeover', 'crashed taker');
    const old = (Date.now() - 5_000) / 1000;
    utimesSync(lock, old, old);
    utimesSync(lock + '.takeover', old, old);
    expect(withFileLock(lock, () => 'ran', opts)).toBe('ran');
  });

  it('never removes a fresh lock another process holds', () => {
    const lock = join(dir, 'z.lock');
    writeFileSync(lock, 'someone else');
    expect(() => withFileLock(lock, () => 'no', opts)).toThrow(/lock busy/);
    expect(readFileSync(lock, 'utf8')).toBe('someone else');
  });
});
