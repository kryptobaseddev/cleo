/**
 * A running warm daemon holds the stores it answered for, so a command that replaces a store must end
 * it, and so must `cleo daemon stop`, which the refusal names (T16797).
 *
 * A process of its own stands in for the daemon: it listens where the real one does and keeps the
 * store open. The vault itself is mocked; `nexus-vault.test.ts` in core covers what a pull does.
 *
 * @task T16797
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { storeOpenElsewhere } from '@cleocode/core/store/writer-lease.js';
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const restoreNexusVault = vi.fn();
vi.mock('@cleocode/core/cloud/nexus-vault.js', () => ({ restoreNexusVault }));

const { pidAlive, readWarmState, spawnWarmDaemon, warmDaemonStatus, warmRunPaths } = await import(
  '../lifecycle.js'
);
const { runCloudPull } = await import('../../lib/nexus-vault-cli.js');
const { daemonCommand } = await import('../../commands/daemon.js');

let home: string;
let store: string;
let written = '';

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'cwh-')));
  vi.stubEnv('CLEO_HOME', home);
  written = '';
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      written += String(chunk);
      return true;
    });
  }
  store = join(home, 'cleo.db');
  const db = new DatabaseSync(store);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (id TEXT)');
  db.close();
  const paths = warmRunPaths(home);
  const entry = join(home, 'stand-in.mjs');
  writeFileSync(
    entry,
    `import { createServer } from 'node:net';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(${JSON.stringify(store)});
db.prepare('SELECT count(*) FROM t').get();
const socket = ${JSON.stringify(paths.socket)};
mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
const server = createServer((s) => s.end());
server.listen(socket, () => {
  writeFileSync(${JSON.stringify(paths.state)}, JSON.stringify({ pid: process.pid, version: 'fake',
    startedAt: new Date().toISOString(), served: 0, rssMb: 1, lastRequestAt: null }));
  rmSync(${JSON.stringify(paths.lock)}, { force: true });
});
process.on('SIGTERM', () => { db.close(); server.close(() => process.exit(0)); });
setTimeout(() => process.exit(0), 60000);
`,
  );
  const started = await spawnWarmDaemon({ paths, entry, waitMs: 10_000 });
  expect(started.started).toBe(true);
  expect(storeOpenElsewhere(store)).toBe(true);
}, 30_000);

afterEach(() => {
  const paths = warmRunPaths(home);
  const pid = readWarmState(paths.state)?.pid;
  if (pid && pidAlive(pid)) process.kill(pid, 'SIGKILL');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  if (process.platform !== 'win32') rmSync(dirname(paths.socket), { recursive: true, force: true });
});

it('a forced pull ends the warm daemon that holds the store, and says what it replaces', async () => {
  const snapshot = {
    checkpointId: 'cp-9',
    deviceName: 'laptop',
    createdAt: '2026-12-30T00:00:00Z',
  };
  restoreNexusVault.mockImplementation(async (opts) => {
    expect(storeOpenElsewhere(store)).toBe(true);
    await opts.releaseStore?.();
    expect(storeOpenElsewhere(store)).toBe(false);
    expect(written).toContain('Ended the warm daemon');
    opts.onReplace?.({ scope: 'project', target: '/x', snapshot, unsent: 3 });
    expect(written).toMatch(/\/x.*cp-9.*laptop/s);
    expect(written).toContain('3 change(s)');
    expect(written).toContain('other cleo commands in this project wait');
    // A plain pull on a project that syncs replaces some files, not the store.
    written = '';
    const only = { count: 1, named: 'adrs: 1 (adrs/adr-3.md)' };
    opts.onReplace?.({ scope: 'project', target: '/x', snapshot, unsent: 0, only });
    expect(written).toMatch(/^Replacing 1 file\(s\).*adrs\/adr-3\.md.*cp-9/);
    expect(written).not.toContain('not sent yet');
    return {
      apiUrl: 'https://api.nexus.test',
      scope: 'project',
      streamId: 'project:p',
      status: 'restored',
      snapshot,
      target: '/x',
      verified: true,
      tables: 1,
      safetyBackup: '/b',
      replica: null,
      warnings: [],
    };
  });
  await runCloudPull({ force: true });
  expect(restoreNexusVault).toHaveBeenCalledOnce();
  expect((await warmDaemonStatus(warmRunPaths(home))).running).toBe(false);
}, 30_000);

it('daemon stop ends the warm daemon, too', async () => {
  await runCommand(daemonCommand, { rawArgs: ['stop', '--cleo-dir', home] });
  expect(storeOpenElsewhere(store)).toBe(false);
  expect((await warmDaemonStatus(warmRunPaths(home))).running).toBe(false);
  expect(written.toLowerCase()).toContain('warm');
}, 30_000);
