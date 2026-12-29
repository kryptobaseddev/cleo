/**
 * A private job (T16289) is forgotten only once its VM, whose disk holds the commit, is proven gone.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOST = join(import.meta.dirname, '..', 'remote', 'host.sh');
const ID = 'cleo-test-job';
const VM = 'agent-rv-cleo-test-job-1';
let root;
let job;
const at = (...parts) => join(root, ...parts);

/** Incus as files: `list` is the VM list; `fail` names the subcommands that fail. */
const INCUS = `#!/bin/sh
grep -qx "$1" "$STUB/fail" 2>/dev/null && exit 1
case "$1" in
  list) cat "$STUB/list" ;;
  delete) grep -vx "$3" "$STUB/list" > "$STUB/list.new"; mv "$STUB/list.new" "$STUB/list" ;;
esac
`;

function host(...args) {
  const env = {
    PATH: `${at('bin')}:${process.env.PATH}`,
    STUB: root,
    CLEO_REMOTE_ROOT: root,
    CLEO_REMOTE_RAM: at('ram'),
  };
  const { status, stdout, stderr } = spawnSync('bash', [HOST, ...args], { env, encoding: 'utf8' });
  return { status, stdout, stderr };
}
const fail = (...commands) => writeFileSync(at('fail'), commands.join('\n'));
const kept = () => [existsSync(job), existsSync(at('timer-stopped')), existsSync(at('vms', ID))];

// flock, /proc and GNU stat: the hosts are Linux.
describe.skipIf(process.platform !== 'linux')('the VM of a finished private job', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'remote-host-'));
    job = at('jobs', ID);
    mkdirSync(at('bin'));
    mkdirSync(at('vms'));
    mkdirSync(job, { recursive: true });
    writeFileSync(at('bin', 'incus'), INCUS);
    // Stopping the job's timer leaves a mark.
    writeFileSync(at('bin', 'systemctl'), '#!/bin/sh\ntouch "$STUB/timer-stopped"\n');
    for (const name of ['incus', 'systemctl']) chmodSync(at('bin', name), 0o755);
    writeFileSync(at('host.env'), 'AGENT_LOCK=/dev/null\n');
    writeFileSync(at('list'), `ci-1\n${VM}\n`);
    writeFileSync(at('vms', ID), `${VM}\n`);
    writeFileSync(join(job, 'spec.env'), `SHA=${'a'.repeat(40)}\nMEM_GIB=8\nCPUS=4\n`);
    for (const name of ['private', 'alive', 'started']) writeFileSync(join(job, name), '');
    writeFileSync(join(job, 'manifest.json'), '{"exitCode":0}');
    utimesSync(join(job, 'manifest.json'), 1, 1); // long past the time to fetch it
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ['delete'],
    ['list'],
  ])('keeps folder, record and timer while "incus %s" fails, then removes all', (command) => {
    fail(command);
    host('__sweep', ID);
    const release = host('release', ID);
    expect(release.stdout).not.toContain('REMOVED');
    expect(release.status).not.toBe(0);
    expect(kept()).toEqual([true, false, true]);

    fail();
    host('__sweep', ID);
    expect(kept()).toEqual([false, true, false]);
  });

  it('says REMOVED once the VM is gone', () => {
    expect(host('release', ID)).toMatchObject({ status: 0, stdout: 'REMOVED\n' });
    expect(kept()).toEqual([false, true, false]);
  });

  it('reaps a recorded VM whose job folder a restart cleared, and no other', () => {
    rmSync(job, { recursive: true });
    fail('delete');
    host('reap');
    expect(existsSync(at('vms', ID))).toBe(true);
    fail();
    host('reap');
    expect(existsSync(at('vms', ID))).toBe(false);
    expect(spawnSync('cat', [at('list')], { encoding: 'utf8' }).stdout).toBe('ci-1\n');
  });
});
