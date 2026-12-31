/**
 * A private job (T16289) is forgotten only once its VM, whose disk holds the commit, is proven gone.
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

  it.each([
    ['MINUTES=12\n', '17', '720'],
    ['', '50', '2700'],
  ])('a command with "%s" asks for that time and is stopped after it', (minutes, needed, limit) => {
    writeFileSync(at('host.env'), 'AGENT_LOCK=/dev/null\nOWN_SLOTS=1\nSLOT_MEM_GIB=12\n');
    appendFileSync(join(job, 'spec.env'), `TYPECHECK=0\nBUILD=0\nSTUDIO=0\n${minutes}`);
    writeFileSync(join(job, 'cmd.sh'), 'true\n');
    writeFileSync(at('bin', 'python3'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    // slots.py run <job> <vm> <GiB> <short> <minutes> timeout -k 600 <seconds> ...
    const words = host('__queued', ID).stdout.trim().split(' ');
    expect(words.slice(7, 12)).toEqual([needed, 'timeout', '-k', '600', limit]);
  });

  // Each part of a run is checked every 5 seconds.
  describe('a run', { timeout: 60_000 }, () => {
    const calls = () => readFileSync(at('calls'), 'utf8');
    beforeEach(() => {
      rmSync(join(job, 'manifest.json'));
      copyFileSync(join(HOST, '..', 'manifest.py'), join(job, 'manifest.py'));
      appendFileSync(at('host.env'), 'VM_IMAGE=image\n');
      writeFileSync(join(job, 'cmd.sh'), 'true\n');
      // The VM boots for two answers, then is ready. The file "dead" names the first call that fails.
      writeFileSync(
        at('bin', 'incus'),
        `#!/bin/sh
echo "$@" >> "$STUB/calls"
[ ! -f "$STUB/dead" ] || { echo "$@" | grep -q "$(cat "$STUB/dead")" && exit 255; }
case "$*" in
  list*) cat "$STUB/list" ;;
  delete*) : > "$STUB/list" ;;
  *is-system-running) n=$(grep -c is-system-running "$STUB/calls"); [ "$n" -gt 2 ] && echo running || echo starting ;;
esac
exit 0
`,
      );
      writeFileSync(at('bin', 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(at('bin', 'jq'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    });

    it('gives its first command only after the boot has ended', () => {
      expect(host('__run', ID, VM, '1').status).toBe(0);
      expect(calls().match(/is-system-running/g)).toHaveLength(3);
      expect(calls().indexOf('mkdir')).toBeGreaterThan(calls().lastIndexOf('is-system-running'));
    });

    it.each([
      '^start ',
      'mkdir',
      'file push',
      'vm.sh prepare',
    ])('leaves no result when "%s" fails, so that the job starts again', (command) => {
      writeFileSync(at('dead'), command);
      expect(host('__run', ID, VM, '1').status).toBe(76);
      expect(existsSync(join(job, 'manifest.json'))).toBe(false);
      expect(existsSync(at('vms', ID))).toBe(false);
    });

    it('says so when the machine had to make room before a step', () => {
      appendFileSync(at('host.env'), 'WATCHDOG_MIN_AVAIL_GIB=999999\n');
      writeFileSync(at('dead'), 'nothing');
      writeFileSync(
        at('bin', 'incus'),
        readFileSync(at('bin', 'incus'), 'utf8').replace(
          'exit 0',
          'case "$*" in *"vm.sh prepare"*) sleep 3 ;; esac',
        ),
      );
      expect(host('__run', ID, VM, '1').status).toBe(77);
      expect(existsSync(join(job, 'manifest.json'))).toBe(false);
    });

    it('keeps the failure of a step', () => {
      writeFileSync(at('dead'), 'vm.sh steps');
      expect(host('__run', ID, VM, '1').status).toBe(255);
      expect(existsSync(join(job, 'manifest.json'))).toBe(true);
    });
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

it('builds Studio with the steps of the release build in ci.yml', () => {
  const read = (...parts) => readFileSync(join(import.meta.dirname, '..', ...parts), 'utf8');
  const ci = read('..', '.github', 'workflows', 'ci.yml')
    .split('Build release JavaScript and Studio content')[1]
    .split('mkdir -p')[0]
    .match(/(pnpm|node) .+/g);
  expect(ci[0]).toBe('pnpm run build');
  const step = read('remote', 'vm.sh').match(/must studio "([^"]+)"/)[1];
  expect(step.split(/\s*(?:\\\n\s*)?&&\s*/)).toEqual(ci.slice(1));
});
