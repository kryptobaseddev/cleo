/** Ended registrations can hold a whole project debrief (T15400). */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ExitCode, type Session } from '@cleocode/contracts';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { expect, it, vi } from 'vitest';
import { parseSoleEnvelope } from '../../../cli/__tests__/helpers/envelope.js';

it('bounds session status without changing selection, binding or the stored debrief', async () => {
  const sandbox = allocateScratch({ owner: 'session.status', purpose: 'budget' });
  const project = join(sandbox, 'project');
  const home = join(sandbox, 'home');
  const cli = resolve(import.meta.dirname, '../../../../dist/cli/index.js');
  const status = (id?: string, args: string[] = [], code = ExitCode.SUCCESS) => {
    const result = spawnSync(process.execPath, [cli, 'session', 'status', ...args], {
      cwd: project,
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: sandbox,
        CLEO_HOME: home,
        CLEO_WARM: '0',
        CLEO_STEWARD_UNIT_DISABLE: '1',
        CLEO_DAEMON_DISABLE: '1',
        CLEO_DISABLE_AUTO_SYNC: '1',
        CLEO_SESSION_ID: id,
      },
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(code);
    return result.stdout;
  };
  try {
    mkdirSync(join(project, '.cleo'), { recursive: true });
    mkdirSync(join(project, '.git'));
    mkdirSync(home);
    vi.stubEnv('CLEO_ROOT', project);
    vi.stubEnv('CLEO_DIR', join(project, '.cleo'));
    vi.stubEnv('CLEO_HOME', home);
    const accessor = await getTaskAccessor(project);
    const empty = parseSoleEnvelope(status(undefined, [], ExitCode.NO_DATA)).data;
    expect(empty).toMatchObject({
      session: { unbound: true, hasActiveSession: false, session: null },
    });
    const live: Session = {
      id: 'ses_live_0001',
      name: 'live',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    };
    const id = 'ses_ended_0001';
    const debriefJson = JSON.stringify({ handoff: { note: '界'.repeat(850000) } });
    await accessor.upsertSingleSession({
      ...live,
      id,
      status: 'ended',
      endedAt: live.startedAt,
      debriefJson,
    });
    await accessor.upsertSingleSession(live);
    await awaitBackgroundOps();
    await closeAllDatabases();
    const unbound = parseSoleEnvelope(status()).data;
    // Another caller's session is reported as active, never shown as this caller's.
    expect(unbound).toMatchObject({
      session: { unbound: true, otherSessionActive: true, hasActiveSession: false, session: null },
    });
    expect(unbound).not.toHaveProperty('session._capped');
    const compact = status(id);
    expect(Buffer.byteLength(compact)).toBeLessThan(9000);
    expect(parseSoleEnvelope(compact).data).toMatchObject({
      session: {
        hasActiveSession: false,
        session: { id, status: 'ended' },
        _capped: { fullView: 'cleo session status --full', trimmed: ['/session/debriefJson'] },
      },
    });
    expect(parseSoleEnvelope(status(id, ['--full'])).data).toHaveProperty(
      'session.session.debriefJson',
      debriefJson,
    );
    expect(status(id, ['--field', '/data/session/session/debriefJson'])).toBe(debriefJson + '\n');
    expect(parseSoleEnvelope(status()).data).toEqual(unbound);
  } finally {
    await awaitBackgroundOps();
    await closeAllDatabases();
    vi.unstubAllEnvs();
    releaseScratch(sandbox);
  }
}, 60000);
