/**
 * T15942: after the checkpoint's own PR merged or closed, every lead view names it and the one
 * command that saves a new checkpoint. Run through the built CLI, as a returning lead would.
 */
import { execFileSync, spawnSync } from 'node:child_process';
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
const PROJECT = 'lead-new-checkpoint';
const LEAD = 'ses_20261227000000_lead00';
const HEADS: Record<number, string> = {
  431: 'a'.repeat(40),
  432: 'b'.repeat(40),
  433: 'c'.repeat(40),
};
const HOLD = "STOP: don't publish before the owner's review";
const VIEWS = {
  resume: ['resume'],
  board: ['session', 'board', '--lead'],
  boardPrs: ['session', 'board', '--lead', '--prs'],
  briefing: ['briefing'],
  resumeBoard: ['resume', '--board'],
};
let root: string;

/** What gh answers: these PRs are open, every other one ended as `end`. */
function github(open: number[], end = 'MERGED') {
  const state = (number: number) => (open.includes(number) ? 'OPEN' : end);
  const view = (number: number) => ({
    state: state(number),
    mergedAt: state(number) === 'MERGED' ? '2026-12-20T12:00:00Z' : null,
    headRefOid: HEADS[number],
    statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  });
  const numbers = Object.keys(HEADS).map(Number);
  const listing = {
    data: {
      repository: {
        id: 'test-repo',
        ...Object.fromEntries(
          numbers.map((number) => [
            'p' + number,
            { number, state: state(number), headRefOid: HEADS[number] },
          ]),
        ),
        pullRequests: {
          totalCount: open.length,
          nodes: open.map((number) => ({ number, headRefOid: HEADS[number] })),
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
  const cases = numbers.map((n) => `"pr view ${n}") echo '${JSON.stringify(view(n))}' ;;`);
  writeFileSync(
    join(root, 'bin/gh'),
    `#!/bin/sh\ncase "$1 $2 $3" in\n${cases.join('\n')}\n"api graphql "*) echo '${JSON.stringify(listing)}' ;;\n*) exit 9 ;;\nesac\n`,
    { mode: 0o700 },
  );
}

/** Run one shell line as the lead. */
function shell(line: string) {
  const home = join(root, 'home');
  const { stdout, stderr } = spawnSync('/bin/sh', ['-c', line], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
      HOME: home,
      CLEO_HOME: home,
      CLEO_ROOT: root,
      CLEO_DIR: join(root, '.cleo'),
      CLEO_SESSION_ID: LEAD,
      CLAUDE_CODE_SESSION_ID: 'here',
      CLEO_WARM: '0',
      CLEO_AGENTMBX_BIN: join(root, 'bin/agentmbx'),
      CLEO_DISABLE_AUTO_SYNC: '1',
      CLEO_DAEMON_DISABLE: '1',
      CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
    },
  });
  const reply = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  expect(reply.success, `${line}\n${stdout}\n${stderr}`).toBe(true);
  return reply.data;
}

const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
const cleo = (...args: string[]) => shell(['cleo', ...args].map(quote).join(' '));

/** Every string in an answer. */
const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(strings)
      : [];

describe.skipIf(!existsSync(join(PKG, 'dist/cli/index.js')))(
  'the way to a new checkpoint after the PR ended (T15942)',
  () => {
    beforeEach(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-new-checkpoint-')));
      vi.stubEnv('CLEO_HOME', join(root, 'home'));
      vi.stubEnv('HOME', join(root, 'home'));
      vi.stubEnv('CLEO_ROOT', undefined);
      vi.stubEnv('CLEO_DIR', undefined);
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      mkdirSync(join(root, '.cleo'));
      mkdirSync(join(root, 'bin'));
      const task = (id: string) => ({ kind: 'task' as const, id });
      writeFileSync(
        join(root, '.cleo/project.json'),
        formatProjectManifest({
          schemaVersion: 1,
          id: PROJECT,
          name: 'New checkpoint',
          resumeAnchors: {
            schemaVersion: 1,
            projectId: PROJECT,
            rootTaskIds: ['T1', 'T2'],
            continuation: task('T1'),
            source: task('T2'),
          },
        }),
      );
      writeFileSync(join(root, '.cleo/project-info.json'), JSON.stringify({ projectId: PROJECT }));
      const fake = (name: string, body: string) =>
        writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      fake('cleo', `exec '${process.execPath}' '${join(PKG, 'bin/cleo.js')}' "$@"`);
      fake('orca', 'exit 9');
      fake('launchctl', 'exit 9');
      const seat = {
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
          session: { cli: 'claude', session_id: 'here' },
        },
      };
      fake('agentmbx', `[ "$1 $2" = 'lead state' ] || exit 9\necho '${JSON.stringify(seat)}'`);
      const at = new Date().toISOString();
      const store = await getTaskAccessor(root);
      for (const id of ['T1', 'T2', 'T3'])
        await store.upsertSingleTask({
          id,
          title: `Work ${id}`,
          description: 'Fixture',
          status: 'pending',
          type: 'task',
          priority: 'high',
          createdAt: at,
          updatedAt: at,
        } as Task);
      await store.upsertSingleSession({
        id: LEAD,
        name: 'lead',
        agentHandle: 'lead',
        agentIdentifier: 'lead',
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: at,
        lastActivity: at,
      } as Session);
      await closeAllDatabases();
      github([431, 432]);
      cleo('review', 'link', '431', '--task', 'T2');
      cleo('review', 'link', '432', '--task', 'T2');
      cleo('update', 'T1', '--checkpoint-pr', '431', '--note', 'Merge PR #431');
    }, 60_000);

    afterEach(async () => {
      await awaitBackgroundOps();
      await closeAllDatabases();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });

    /** The line each view shows, from its first command on. */
    const commands = (views: Partial<typeof VIEWS>, end: string) =>
      Object.entries(views).map(([name, args]) => {
        const said = `PR #431 was ${end.toLowerCase()}.`;
        const line = strings(cleo(...args)).find((item) => item.startsWith(said)) ?? '';
        expect(line, name).toContain('Its lead saves a new checkpoint');
        return line.slice(line.indexOf(': cleo ') + 2);
      });

    it.each([
      { end: 'MERGED', left: [432], held: undefined },
      { end: 'MERGED', left: [], held: 'T1' },
      { end: 'CLOSED', left: [432], held: 'T1' },
      { end: 'CLOSED', left: [], held: 'T2' },
    ])('$end, open $left, held by $held', ({ end, left, held }) => {
      if (held) cleo('update', held, '--note', HOLD);
      github(left, end);
      cleo('review', 'refresh', '--task', 'T2');
      const lines = new Set(commands(VIEWS, end));
      const target = left.length
        ? '--checkpoint-pr 432'
        : '--checkpoint-task "<open unclaimed task>"';
      const blocker = held === 'T1' ? ` --blocker ${quote(HOLD)}` : '';
      const line = `cleo update T1 ${target} --note "<next action>"${blocker}`;
      expect([...lines]).toEqual([line]);

      const action = left.length ? 'Merge PR #432' : 'Start the next task';
      shell(line.replace('<next action>', action).replace('<open unclaimed task>', 'T3'));
      for (const [name, args] of Object.entries(VIEWS)) {
        const text = strings(cleo(...args)).join('\n');
        expect(text, name).not.toContain('PR #431 was');
        expect(text, name).not.toContain('Merge PR #431');
        expect(text, name).toContain(left.length ? '#432' : 'T3');
        if (held) expect(text, name).toContain(HOLD);
      }
      const { savedNextAction, status } = cleo('resume');
      expect(savedNextAction).toBe(action);
      if (!held) expect(status).toBe('checked');
    }, 120_000);

    it('a held board that asked no one about the PR gives the command on that condition', () => {
      const board = () => cleo(...VIEWS.board);
      expect(board()).not.toHaveProperty('newCheckpoint');
      cleo('update', 'T1', '--note', HOLD);
      github([432]);
      const { newCheckpoint, handoffState } = board();
      expect(handoffState).toBe('held');
      const line = `cleo update T1 --checkpoint-pr 432 --note "<next action>" --blocker ${quote(HOLD)}`;
      expect(newCheckpoint).toBe(
        `Unless PR #431 is still open, its lead saves a new checkpoint: ${line}`,
      );
      github([431, 432]);
      expect(cleo(...VIEWS.boardPrs)).not.toHaveProperty('newCheckpoint');
    }, 60_000);

    it('links an open PR first, and names a saved queue that still lists the old one', () => {
      github([433]);
      const { resume, boardPrs } = VIEWS;
      const [line = '', ...others] = commands({ resume, boardPrs }, 'MERGED');
      expect(line).toBe(
        'cleo review link 433 --task T2 && cleo update T1 --checkpoint-pr 433 --note "<next action>"',
      );
      expect(others).toEqual([line]);
      const openPRs = [{ number: 431, head: HEADS[431] }];
      cleo('update', 'T2', '--note', JSON.stringify({ openPRs }));
      expect(strings(cleo('resume')).join('\n')).toContain(
        'PR #431 was merged. First take it out of openPRs on T2.',
      );
      cleo('update', 'T2', '--note', JSON.stringify({ openPRs: [] }));
      cleo('update', 'T2', '--note', 'The queue is in the links again.');
      shell(line.replace('<next action>', 'Merge PR #433'));
      expect(cleo('resume')).toMatchObject({ savedNextAction: 'Merge PR #433', status: 'checked' });
    }, 120_000);
  },
);
