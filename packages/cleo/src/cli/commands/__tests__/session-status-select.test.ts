import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { generateSessionId } from '@cleocode/core/sessions/session-id.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../__tests__/helpers/envelope.js';

describe('session status explicit selection', () => {
  const caller = generateSessionId();
  const target = generateSessionId();
  const debriefJson = JSON.stringify({ handoff: { note: '界'.repeat(10000) } });
  const cli = resolve(import.meta.dirname, '../../../../dist/cli/index.js');
  let root: string;
  let home: string;
  beforeAll(async () => {
    home = allocateScratch({ owner: 'session.status', purpose: 'selection' });
    root = join(home, 'project');
    mkdirSync(join(root, '.cleo'), { recursive: true });
    mkdirSync(join(root, '.git'));
    symlinkSync('/bin/bash', join(home, 'claude'));
    vi.stubEnv('CLEO_ROOT', root);
    vi.stubEnv('CLEO_DIR', join(root, '.cleo'));
    vi.stubEnv('CLEO_HOME', join(home, 'global'));
    const acc = await getTaskAccessor(root);
    const session: Session = {
      id: caller,
      name: 'caller',
      scope: { type: 'global' },
      status: 'active',
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    };
    await acc.upsertSingleSession(session);
    await acc.upsertSingleSession({
      ...session,
      id: target,
      name: 'target',
      status: 'ended',
      endedAt: session.startedAt,
      debriefJson,
    });
    await awaitBackgroundOps();
    await closeAllDatabases();
  });
  afterAll(async () => {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(home);
  });
  function run(args: string[], sessionId?: string, below: string[] = []) {
    const [program = '', ...argv] = [...below, process.execPath, cli, ...args];
    const r = spawnSync(program, argv, {
      cwd: root,
      encoding: 'utf8',
      timeout: 15000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLEO_HOME: join(home, 'global'),
        CLEO_SESSION_ID: sessionId,
        TERM_SESSION_ID: 'unbound-terminal',
        CLEO_AGENTMBX_DISABLE: '1',
        CLEO_WARM: '0',
        CLEO_STEWARD_UNIT_DISABLE: '1',
        CLEO_DAEMON_DISABLE: '1',
        CLEO_DISABLE_AUTO_SYNC: '1',
      },
    });
    expect(r.error).toBeUndefined();
    return r;
  }
  function status(...args: string[]) {
    const r = run(['session', 'status', ...args], caller);
    return { exit: r.status, bytes: Buffer.byteLength(r.stdout), ...parseSoleEnvelope(r.stdout) };
  }
  it('T15876: both status views explain an unbound caller and writes fail before implicit start', () => {
    const json = run(['session', 'status', '--full']);
    expect(parseSoleEnvelope(json.stdout)).toMatchObject({
      data: {
        session: {
          hasActiveSession: false,
          unbound: true,
          session: null,
          fix: expect.stringContaining('cleo session start'),
        },
      },
    });
    expect(json.stdout).not.toContain(caller);
    const human = run(['session', 'status', '--human']);
    expect(human.stdout).toMatch(/no session is bound/i);
    expect(human.stdout).toContain('cleo session start');
    expect(human.stdout).not.toContain(caller);
    const bound = run(['session', 'status', '--human'], caller);
    expect(bound.stdout).toContain(caller);
    expect(bound.stdout).toContain('env');
    // Below an agent's program: without one above it, a tab is a person's, and it may write.
    const write = run(['add', 'Crossed write', '--acceptance', 'Must never be saved'], undefined, [
      join(home, 'claude'),
      '-c',
      '"$0" "$@"; exit $?',
    ]);
    expect(parseSoleEnvelope(write.stdout)).toMatchObject({
      success: false,
      error: { codeName: 'E_SESSION_UNBOUND', fix: expect.stringContaining('cleo session start') },
    });
  });

  it('selects an ended row over the active caller', () => {
    const compact = status('--session', target);
    expect(compact.bytes).toBeLessThan(9000);
    expect(compact).toMatchObject({
      exit: 0,
      success: true,
      data: {
        session: {
          session: { id: target, status: 'ended' },
          callerSessionId: caller,
          hasActiveSession: false,
          _capped: {
            fullView: `cleo session status --session ${target} --full`,
            trimmed: ['/session/debriefJson'],
          },
        },
      },
    });
  });
  it.each([
    [generateSessionId(), 'E_NOT_FOUND'],
    ['bad', 'E_INVALID_INPUT'],
    ['', 'E_INVALID_INPUT'],
  ])('rejects %s instead of silently returning the caller', (id, code) => {
    const r = status('--session', id);
    expect(r.exit).not.toBe(0);
    expect(r).toMatchObject({
      success: false,
      error: { codeName: code, fix: 'cleo session list --all' },
    });
  });
  it('leaves no-selector behavior unchanged after a full read', () => {
    expect(status('--session', target, '--full')).toMatchObject({
      exit: 0,
      data: { session: { session: { id: target, debriefJson } } },
    });
    expect(status()).toMatchObject({
      exit: 0,
      success: true,
      data: { session: { session: { id: caller, status: 'active' }, hasActiveSession: true } },
    });
  });
});
