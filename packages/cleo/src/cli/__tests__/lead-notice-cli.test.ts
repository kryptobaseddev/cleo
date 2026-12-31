/**
 * T15942: what a session that is not the recorded lead is told, through the built CLI. Each
 * command is its own process, because the late answers of a slow AgentMBX only show there.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { awaitBackgroundOps } from '@cleocode/core/store/background-ops';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PKG = join(import.meta.dirname, '../../..');
const PROJECT = 'lead-notice-cli';
const LEAD = 'ses_20261227000000_lead00';
const OTHER = 'ses_20261227000001_other0';
let root: string;

/** AgentMBX answers after `delay` seconds that `conversation` leads as `lead`. */
function seat(conversation: string, delay = 0) {
  const state = {
    key: PROJECT,
    epoch: 1,
    state: 'live',
    evidence: null,
    head: {
      agent: 'lead',
      host: 'box',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: conversation },
    },
  };
  writeFileSync(
    join(root, 'agentmbx'),
    `#!/bin/sh\n[ "$1 $2" = 'lead state' ] || exit 9\n/bin/sleep ${delay}\necho '${JSON.stringify(state)}'\n`,
    { mode: 0o700 },
  );
}

async function addSession(id: string, name: string | null, parent?: string) {
  const at = new Date().toISOString();
  await (await getTaskAccessor(root)).upsertSingleSession({
    id,
    name: name ?? id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
    ...(name && { agentHandle: name, agentIdentifier: name }),
    ...(parent && { parentSessionId: parent }),
  } as Session);
}

/** Run one command as `session` inside `conversation`, and return what it wrote. */
async function run(
  session: string,
  conversation: string | null,
  extra: Record<string, string>,
  args: string[],
  closed = false,
) {
  const home = join(root, 'home');
  const child = spawn(process.execPath, [join(PKG, 'bin/cleo.js'), ...args], {
    cwd: root,
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      CLEO_HOME: home,
      CLEO_ROOT: root,
      CLEO_DIR: join(root, '.cleo'),
      CLEO_SESSION_ID: session,
      CLEO_WARM: '0',
      CLEO_AGENTMBX_BIN: join(root, 'agentmbx'),
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
      ...(conversation && { CLAUDE_CODE_SESSION_ID: conversation }),
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  if (closed) child.stdout.destroy();
  await once(child, 'close');
  return { stdout, stderr };
}

/** Run one command, and return its lead notices. */
async function cleo(
  session: string,
  conversation: string | null,
  extra: Record<string, string> = {},
  args = ['update', 'T1', '--note', 'Progress'],
) {
  const from = performance.now();
  const { stdout } = await run(session, conversation, extra, args);
  const reply = JSON.parse(stdout) as {
    success: boolean;
    meta: { warnings?: { code: string; message: string }[] };
  };
  expect(reply.success, stdout).toBe(true);
  const told = (reply.meta.warnings ?? []).filter(({ code }) =>
    ['W_LEAD_NOT_RECORDED', 'W_LEAD_SEAT_UNVERIFIED'].includes(code),
  );
  return { told, codes: told.map(({ code }) => code), ms: performance.now() - from };
}

const saved = async () =>
  (await (await getTaskAccessor(root)).getMetaValue<{ sessionId: string }>('lead_checkpoint'))
    ?.sessionId;

describe.skipIf(!existsSync(join(PKG, 'dist/cli/index.js')))(
  'lead notices of the built CLI (T15942)',
  () => {
    beforeEach(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-lead-notice-')));
      vi.stubEnv('CLEO_HOME', join(root, 'home'));
      vi.stubEnv('HOME', join(root, 'home'));
      vi.stubEnv('CLEO_ROOT', undefined);
      vi.stubEnv('CLEO_DIR', undefined);
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      mkdirSync(join(root, '.cleo'));
      writeFileSync(
        join(root, '.cleo/project.json'),
        formatProjectManifest({ schemaVersion: 1, id: PROJECT, name: 'Lead notices' }),
      );
      writeFileSync(join(root, '.cleo/project-info.json'), JSON.stringify({ projectId: PROJECT }));
      const at = new Date().toISOString();
      await (await getTaskAccessor(root)).upsertSingleTask({
        id: 'T1',
        title: 'Work',
        description: 'Fixture',
        status: 'pending',
        type: 'task',
        priority: 'high',
        createdAt: at,
        updatedAt: at,
      } as Task);
      await addSession(LEAD, 'lead');
    });

    afterEach(async () => {
      await awaitBackgroundOps();
      await closeAllDatabases();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    });

    it('shows a refusal that came after the response with the next command, once', async () => {
      seat('elsewhere', 0.3);
      expect((await cleo(LEAD, 'here')).codes).toEqual([]);
      const { told, codes } = await cleo(LEAD, 'here');
      expect(codes).toEqual(['W_LEAD_NOT_RECORDED']);
      expect(told[0]?.message).toContain('cleo session start --agent <your-name>');
      expect(told[0]?.message).toContain(
        'agentmbx identity claim lead --cli claude --session "$CLAUDE_CODE_SESSION_ID"',
      );
      expect((await cleo(LEAD, 'here')).codes).toEqual([]);
      // The commands it names end the matter.
      seat('elsewhere');
      const noMail = { CLEO_AGENTMBX_DISABLE: '1' };
      await cleo(LEAD, 'here', noMail, ['session', 'end']);
      await cleo('', 'here', noMail, [
        'session',
        'start',
        '--agent',
        'helper',
        '--scope',
        'global',
      ]);
      expect((await cleo('', 'here')).codes).toEqual([]);
    }, 60_000);

    it.each([
      0.6, 3,
    ])('reports a skipped automatic checkpoint once when AgentMBX needs %s s', async (delay) => {
      seat('here', delay);
      const runs = [await cleo(LEAD, 'here'), await cleo(LEAD, 'here'), await cleo(LEAD, 'here')];
      expect(runs.flatMap(({ codes }) => codes)).toEqual(['W_LEAD_SEAT_UNVERIFIED']);
      const message = runs.flatMap(({ told }) => told)[0]?.message;
      expect(message).toContain(
        'Automatic lead checkpoint skipped because AgentMBX did not answer in time',
      );
      expect(message).toContain('cleo session board --lead --crash-checkpoint.');
      expect(message).toContain('unverifiedSave.read');
      expect(message).not.toContain('--field');
      expect(await saved()).toBeUndefined();
    }, 60_000);

    it.each([
      [0, '--field', '/data/task/id'],
      [0, '--field', 'title'],
      [0, '--output', 'id'],
      [0, '--output', 'table'],
      [0.3, '--output', 'table'],
      [0, '--output', 'silent'],
      [0, '--summary'],
    ])(
      'with AgentMBX answering after %s s, shows the notice once beside the answer of %s %s',
      async (delay, ...flags) => {
        seat('elsewhere', delay);
        let told = '';
        // A check slower than the response, as on a busy runner, leaves the notice to a later command.
        for (let i = 0; i < 5 && !told.includes('not recorded as the lead'); i++) {
          const { stdout, stderr } = await run(LEAD, 'here', {}, ['show', 'T1', ...flags]);
          expect(stdout).not.toContain('not recorded as the lead');
          told += stderr;
        }
        expect(told.split('not recorded as the lead')).toHaveLength(2);
        expect((await cleo(LEAD, 'here')).codes).toEqual([]);
      },
      60_000,
    );

    it.each([
      ['--field', 'title', '--quiet'],
      ['a closed output'],
    ])('keeps the notice for the next command after %s %s %s', async (...flags) => {
      seat('elsewhere');
      const closed = flags[0] === 'a closed output';
      const args = ['show', 'T1', ...(closed ? [] : flags)];
      const { stdout, stderr } = await run(LEAD, 'here', {}, args, closed);
      expect(stdout + stderr).not.toContain('not recorded as the lead');
      const plain = [await cleo(LEAD, 'here', {}, ['show', 'T1']), await cleo(LEAD, 'here')];
      expect(plain.map(({ codes }) => codes)).toEqual([['W_LEAD_NOT_RECORDED'], []]);
    }, 60_000);

    it('saves the lead at the turn end once AgentMBX answers within the full wait', async () => {
      seat('here', 0.6);
      expect(await saved()).toBeUndefined();
      await cleo(LEAD, 'here');
      expect(await saved()).toBeUndefined();
      const stop = ['hook', 'stop', '--provider', 'claude-code', '--refresh-lead-checkpoint'];
      await run(LEAD, 'here', {}, stop);
      expect(await saved()).toBe(LEAD);
    }, 60_000);

    it('tells a declared lead too, and waits in full for only one command a minute', async () => {
      seat('here', 5);
      const role = { CLEO_AGENT_ROLE: 'lead' };
      const runs = [];
      for (let i = 0; i < 3; i++) runs.push(await cleo(LEAD, 'here', role));
      expect(runs.flatMap(({ codes }) => codes)).toEqual(['W_LEAD_SEAT_UNVERIFIED']);
      const [first, ...later] = runs.map(({ ms }) => ms);
      for (const ms of later) expect(ms).toBeLessThan((first ?? 0) - 900);
    }, 60_000);

    it('tells a lead in a shell without a provider id once, and saves nothing', async () => {
      // A check without an answer must not silence the next commands (T16398).
      seat('here', 5);
      expect((await cleo(LEAD, null)).codes).toEqual([]);
      seat('here');
      const heard = [];
      // An answer slower than the response, as on a busy runner, is told by a later command.
      for (let i = 0; i < 5 && heard.length === 0; i++)
        heard.push(...(await cleo(LEAD, null)).told);
      heard.push(...(await cleo(LEAD, null)).told);
      expect(heard.map(({ code }) => code)).toEqual(['W_LEAD_SEAT_UNVERIFIED']);
      expect(heard[0]?.message).toContain('no single agent session id');
      expect(await saved()).toBeUndefined();
      await addSession(OTHER, 'builder');
      // A declared lead hears it without a check, so a stuck AgentMBX cannot hold it up.
      seat('here', 5);
      const role = { CLEO_AGENT_ROLE: 'lead' };
      const declared = [await cleo(OTHER, null, role), await cleo(OTHER, null, role)];
      expect(declared.map(({ codes }) => codes)).toEqual([['W_LEAD_SEAT_UNVERIFIED'], []]);
      seat('here', 0.17);
      await addSession('ses_20261227000002_third0', 'third');
      expect((await cleo('ses_20261227000002_third0', null)).codes).toEqual([]);
      expect((await cleo('ses_20261227000002_third0', null)).codes).toEqual([]);
    }, 60_000);

    it('tells each of two alternating sessions once, and again when the state changes', async () => {
      seat('elsewhere');
      await addSession(OTHER, null);
      const codes = [];
      for (let i = 0; i < 6; i++)
        codes.push(...(await cleo(i % 2 ? OTHER : LEAD, i % 2 ? 'two' : 'one')).codes);
      expect(codes).toEqual(['W_LEAD_NOT_RECORDED', 'W_LEAD_NOT_RECORDED']);
      // The lead gets the seat, then loses it again.
      seat('one');
      for (let i = 0; i < 2; i++) expect((await cleo(LEAD, 'one')).codes).toEqual([]);
      expect(await saved()).toBe(LEAD);
      seat('elsewhere');
      const lost = [await cleo(LEAD, 'one'), await cleo(LEAD, 'one')];
      expect(lost.flatMap((run) => run.codes)).toEqual(['W_LEAD_NOT_RECORDED']);
    }, 90_000);

    it('does not alarm a named subagent in the conversation of the lead', async () => {
      seat('here');
      expect((await cleo(LEAD, 'here')).codes).toEqual([]);
      await addSession(OTHER, 'sub', LEAD);
      for (let i = 0; i < 2; i++)
        expect((await cleo(OTHER, 'here', { CLEO_AGENT_ID: 'sub' })).codes).toEqual([]);
    }, 60_000);

    it('names the unreadable checkout of the dead lead', async () => {
      seat('here');
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=F',
            '-c',
            'user.email=f@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd: root, stdio: 'ignore' },
        );
      git('commit', '-q', '--allow-empty', '-m', 'base');
      git('worktree', 'add', '-qb', 'task/T1', join(root, 'home/T1'));
      await cleo(LEAD, 'here', {}, ['claim', 'T1']);
      await (await getTaskAccessor(root)).upsertSingleSession({
        ...((await (await getTaskAccessor(root)).loadSessions()).find(
          ({ id }) => id === LEAD,
        ) as Session),
        status: 'ended',
        endedAt: new Date().toISOString(),
      });
      writeFileSync(join(root, 'home/T1/.git'), 'gitdir: /nowhere\n');
      const child = execFileSync(
        process.execPath,
        [join(PKG, 'bin/cleo.js'), 'session', 'board', '--lead', '--no-prs', '--no-mbx'],
        {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: {
            PATH: process.env['PATH'],
            HOME: join(root, 'home'),
            CLEO_HOME: join(root, 'home'),
            CLEO_ROOT: root,
            CLEO_WARM: '0',
            CLEO_AGENTMBX_BIN: join(root, 'agentmbx'),
            CLEO_DAEMON_DISABLE: '1',
            CLEO_DISABLE_AUTO_SYNC: '1',
            CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
          },
        },
      );
      expect(child).toMatch(/not fully checked, among them \S*T1 \(T1\)/);
    }, 60_000);
  },
);
