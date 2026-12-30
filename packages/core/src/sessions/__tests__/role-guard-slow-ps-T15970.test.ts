/**
 * A slow `ps` must not hide a second copy of a conversation, nor lock out the only one (T15970).
 * A stand-in `ps` answers late. The caller's parent process stands for its harness.
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import {
  bindTerminalToSession,
  listSessionBindingKeys,
  requireBoundSession,
} from '../../store/session-store.js';
import { assertSessionHolder, resumeAsHolder } from '../role-guard.js';
import {
  CALLER_START_KEY,
  isScriptOf,
  LAUNCHER_PARENT_KEY,
  TERMINAL_KEY_SOURCES,
} from '../terminal-identity.js';

const ID = 'ses_20261227090000_lead01';
const START = 'Sun Dec 27 05:49:21 2026';
const provider = {
  key: 'env:CLAUDE_CODE_SESSION_ID=shared',
  source: 'CLAUDE_CODE_SESSION_ID',
  kind: 'provider' as const,
};
const harness = (pid: number) => ({
  key: `harness:claude:${pid}@${START}|${provider.key}`,
  source: 'process',
  kind: 'harness' as const,
});

describe.skipIf(process.platform === 'win32')('a slow ps (T15970)', () => {
  let root: string;
  let run = 0;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cleo-slow-ps-'));
    await mkdir(join(root, '.cleo'));
    for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
    for (const name of ['CLEO_AGENT_ID', 'CLEO_DIR', 'CLEO_ROOT']) vi.stubEnv(name, undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'shared');
    // Each case is a new caller, so no row read for an earlier one is reused.
    Reflect.set(globalThis, CALLER_START_KEY, `case-${++run}`);
    const accessor = await getTaskAccessor(root);
    const at = new Date().toISOString();
    await accessor.upsertSingleSession({
      id: ID,
      name: 'lead',
      status: 'active',
      scope: { type: 'global' },
      startedAt: at,
      lastActivity: at,
      agentHandle: 'the-lead',
    });
  });

  afterEach(async () => {
    Reflect.deleteProperty(globalThis, CALLER_START_KEY);
    Reflect.deleteProperty(globalThis, LAUNCHER_PARENT_KEY);
    vi.unstubAllEnvs();
    const { closeAllDatabases } = await import('../../store/sqlite.js');
    await closeAllDatabases();
    await rm(root, { recursive: true, force: true });
  });

  const fakePs = async (script: string) => {
    const bin = join(root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'ps'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
  };
  /** Every process is a claude that `ps` names after this many seconds. */
  const slowPs = (seconds: number) => fakePs(`sleep ${seconds}\necho '1 ${START} claude'`);
  const heldBy = (pid: number, key = harness(pid)) =>
    bindTerminalToSession(ID, root, [provider, key]);
  /** One write that names the session (CLEO_SESSION_ID) and one that finds it by conversation. */
  const writes = () =>
    Promise.allSettled([assertSessionHolder(root, ID), assertSessionHolder(root)]);
  const allowed = [{ status: 'fulfilled' }, { status: 'fulfilled' }];

  it('refuses the second copy when ps takes two seconds', async () => {
    await slowPs(2);
    await heldBy(process.pid);
    for (const write of await writes())
      expect(write).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringContaining(`(pid ${process.pid}) holds agent:the-lead`) },
      });
  }, 60_000);

  it('lets the only holder write when ps takes two seconds', async () => {
    await slowPs(2);
    await heldBy(process.ppid);
    expect(await writes()).toMatchObject(allowed);
  }, 60_000);

  it('says that the check was incomplete when ps never answers', async () => {
    await slowPs(30);
    await heldBy(process.pid);
    for (const write of await writes())
      expect(write).toMatchObject({
        status: 'rejected',
        reason: {
          message: expect.stringMatching(/check .* is incomplete.*Nothing was written/),
          fix: expect.stringContaining('Run the same command again'),
          details: { duplicateBinding: `unread pid ${process.ppid}` },
        },
      });
  }, 60_000);

  describe.each([
    ['fails', 'exit 1'],
    ['prints nothing', 'exit 0'],
  ])('when ps %s', (_how, script) => {
    it('refuses the second copy', async () => {
      await fakePs(script);
      await heldBy(process.pid);
      for (const write of await writes())
        expect(write).toMatchObject({
          status: 'rejected',
          reason: { details: { duplicateBinding: `unread pid ${process.ppid}` } },
        });
    });

    it('knows the holder by its pid, also one started by name', async () => {
      await fakePs(script);
      const { key, ...rest } = harness(process.ppid);
      const agent = `#agent=the-lead|${provider.key}|agent:the-lead`;
      await heldBy(process.ppid, { ...rest, key: key.replace(`|${provider.key}`, agent) });
      expect(await writes()).toMatchObject(allowed);
    });
  });

  describe.each([
    ['fails', 'exit 1'],
    ['never answers', 'sleep 30'],
  ])('behind the launcher when ps %s', (_how, script) => {
    const passed = (value: string) => Reflect.set(globalThis, LAUNCHER_PARENT_KEY, value);

    it('knows the holder by the parent the launcher passed', async () => {
      const holder = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      try {
        await fakePs(script);
        await heldBy(Number(holder.pid));
        passed(`${process.ppid}:${holder.pid}`);
        expect(await writes()).toMatchObject(allowed);
      } finally {
        holder.kill();
      }
    }, 60_000);

    it('refuses a second copy, whose launcher passes its own parent', async () => {
      const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      try {
        await fakePs(script);
        await heldBy(process.pid);
        passed(`${process.ppid}:${other.pid}`);
        for (const write of await writes())
          expect(write).toMatchObject({
            status: 'rejected',
            reason: { details: { duplicateBinding: `unread pid ${other.pid}` } },
          });
      } finally {
        other.kill();
      }
    }, 60_000);

    it.each([
      ['a launcher that names itself', () => `${process.ppid}:${process.ppid}`],
      ['a launcher whose parent is its own child', () => `${process.ppid}:${process.pid}`],
      ['a value inherited from another launcher', () => `${process.pid}:${process.pid}`],
      ['a malformed value', () => `${process.ppid}:${process.pid}:1`],
    ])(
      'refuses %s',
      async (_what, value) => {
        await fakePs(script);
        await heldBy(process.pid);
        passed(value());
        for (const write of await writes())
          expect(write).toMatchObject({
            status: 'rejected',
            reason: { details: { duplicateBinding: `unread pid ${process.ppid}` } },
          });
      },
      60_000,
    );
  });

  it('tells a script to try again when ps cannot read a program above it (T16472)', async () => {
    const above = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    try {
      // The program that runs the script is read; the one above it, perhaps the holder, is not.
      await fakePs(
        `case "$*" in *"-p ${process.ppid}") echo '${above.pid} ${START} node step.js' ;; *) exit 1 ;; esac`,
      );
      await heldBy(process.pid);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', undefined);
      vi.stubEnv('CLEO_AGENT_ID', 'the-lead');
      vi.stubEnv('CLEO_SESSION_ID', ID);
      await expect(assertSessionHolder(root, ID)).rejects.toMatchObject({
        fix: expect.stringContaining('Run the same command again'),
        details: { duplicateBinding: `unread pid ${above.pid}` },
      });
    } finally {
      above.kill();
    }
  });

  it('takes a caller with two conversation ids for a script only when it names the session (T16472)', async () => {
    await slowPs(0);
    const both = {
      key: `ambiguous:${provider.key}&env:CODEX_THREAD_ID=other`,
      source: 'CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID',
      kind: 'ambiguous' as const,
    };
    const { key } = harness(process.ppid);
    expect(isScriptOf(key, [both], ID)).toBe(false);
    vi.stubEnv('CLEO_SESSION_ID', ID);
    expect(isScriptOf(key, [both], ID)).toBe(true);
  });

  it('believes a working ps, not the launcher', async () => {
    const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    try {
      await slowPs(0);
      await heldBy(Number(other.pid));
      Reflect.set(globalThis, LAUNCHER_PARENT_KEY, `${process.ppid}:${other.pid}`);
      for (const write of await writes()) expect(write).toMatchObject({ status: 'rejected' });
    } finally {
      other.kill();
    }
  });

  it('refuses another conversation of the holder process when ps fails', async () => {
    await fakePs('exit 1');
    await heldBy(process.ppid);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'another');
    await expect(assertSessionHolder(root, ID)).rejects.toMatchObject({
      details: { duplicateBinding: `unread pid ${process.ppid}` },
    });
  });

  it('asks once more when ps was killed', async () => {
    const once = join(root, 'asked');
    await fakePs(`[ -e ${once} ] || { : > ${once}; kill -9 $$; }\necho '1 ${START} claude'`);
    await heldBy(process.pid);
    for (const write of await writes())
      expect(write).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringContaining('holds agent:the-lead') },
      });
  });

  it.each([
    ['is missing', undefined],
    ['is not permitted', 0o644],
  ])('lets the holder and a worker named beside it write where ps %s', async (_how, mode) => {
    const bin = join(root, 'bin');
    await mkdir(bin);
    if (mode) await writeFile(join(bin, 'ps'), '', { mode });
    vi.stubEnv('PATH', bin);
    await heldBy(process.ppid);
    expect(await writes()).toMatchObject(allowed);
    const { key, ...rest } = harness(process.ppid);
    const agent = `#agent=the-lead|${provider.key}|agent:the-lead`;
    await heldBy(process.ppid, { ...rest, key: key.replace(`|${provider.key}`, agent) });
    expect(await writes()).toMatchObject(allowed);
  });

  it.each([
    ['fails', 0o755],
    ['is not permitted', 0o644],
  ])('names the exported id, not a resume that would not hold, when ps %s', async (_how, mode) => {
    await fakePs('exit 1');
    await chmod(join(root, 'bin', 'ps'), mode);
    if (mode === 0o644) vi.stubEnv('PATH', join(root, 'bin'));
    const accessor = await getTaskAccessor(root);
    const resume = () => resumeAsHolder(root, accessor, ID);
    const recorded = async () => (await listSessionBindingKeys([ID], root)).get(ID);
    await heldBy(2 ** 30);
    const before = await recorded();
    const byId = expect.stringContaining(`export CLEO_SESSION_ID=${ID}' before every later`);
    await expect(requireBoundSession('write', root)).rejects.toMatchObject({ fix: byId });
    await expect(resume()).rejects.toMatchObject({
      message: expect.stringContaining('Nothing was written'),
      fix: byId,
    });
    expect(await recorded()).toEqual(before);
    vi.stubEnv('CLEO_SESSION_ID', ID);
    await expect(resume()).resolves.toBeDefined();
    await expect(assertSessionHolder(root, ID)).resolves.toBeUndefined();
  });

  it('lets the recorded holder resume its own session when ps fails', async () => {
    await fakePs('exit 1');
    await heldBy(process.ppid);
    await expect(resumeAsHolder(root, await getTaskAccessor(root), ID)).resolves.toBeDefined();
  });

  it('counts a lead that was resumed by its session id alone as a holder', async () => {
    await slowPs(30);
    const { key, ...rest } = harness(process.pid);
    await heldBy(process.pid, { ...rest, key: `${key}|session:${ID}` });
    for (const write of await writes())
      expect(write).toMatchObject({
        status: 'rejected',
        reason: { details: { duplicateBinding: `unread pid ${process.ppid}` } },
      });
  }, 60_000);

  it('knows the only holder by its pid when ps never answers', async () => {
    await slowPs(30);
    await heldBy(process.ppid);
    expect(await writes()).toMatchObject(allowed);
  }, 60_000);

  it('lets a returning lead write when the bound process is gone and ps never answers', async () => {
    await slowPs(30);
    await heldBy(2 ** 30);
    expect(await writes()).toMatchObject(allowed);
  }, 60_000);
});
