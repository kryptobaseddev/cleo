/**
 * T15847: callers of different projects, sessions and agents take turns through one real warm
 * daemon, and each gets what the direct CLI answers. What only a new process may do (a disputed
 * conversation, a damaged store) is left to it. T16149 adds the memory reads.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session, Task } from '@cleocode/contracts';
import { globalNativeDb } from '@cleocode/core/memory/global-brain';
import { getTaskAccessor } from '@cleocode/core/store/data-accessor';
import { bindTerminalToSession } from '@cleocode/core/store/session-store';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { warmRunPaths } from '../warm/lifecycle.js';
import { WARM_FRAME_DISPATCH, WARM_PROTOCOL_VERSION, type WarmRequest } from '../warm/protocol.js';

const PKG = join(import.meta.dirname, '../../..');
const BUILT = existsSync(join(PKG, 'dist/cli/index.js'));
/** Below init, so the harness running this suite is no ancestor of the CLI. */
const NEUTRAL = `/bin/sh -c 'while kill -0 "$0" 2>/dev/null; do sleep 0.01; done; "$@" 3>&-; echo $? >&3' $$ "$@" &`;
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];
let sandbox: string;

interface Caller {
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
}

const environment = () => ({
  PATH: process.env['PATH'] ?? '',
  HOME: join(sandbox, 'home'),
  CLEO_HOME: join(sandbox, 'home'),
  CLEO_NATIVE: '0',
  CLEO_WARM_AUTOSTART: '0',
  CLEO_AGENTMBX_BIN: join(sandbox, 'agentmbx'),
  CLEO_DISABLE_AUTO_SYNC: '1',
  CLEO_DAEMON_DISABLE: '1',
  CLEO_NO_UPDATE_NOTICE: '1',
  CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS: '1',
  CLEO_EXECUTION_SESSION_ID: 'warm-callers',
});

/** One project with a task and one active session per name, oldest first. */
async function project(name: string, sessions: Record<string, string>): Promise<string> {
  const root = join(sandbox, name);
  mkdirSync(join(root, '.cleo'), { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  writeFileSync(
    join(root, '.cleo/project.json'),
    formatProjectManifest({ schemaVersion: 1, id: name, name }),
  );
  writeFileSync(join(root, '.cleo/project-info.json'), JSON.stringify({ projectId: name }));
  const accessor = await getTaskAccessor(root);
  const at = new Date().toISOString();
  await accessor.upsertSingleTask({
    id: 'T1',
    title: `Work of ${name}`,
    description: 'Fixture',
    status: 'pending',
    type: 'task',
    priority: 'high',
    createdAt: at,
    updatedAt: at,
  } as Task);
  let started = Date.now() - 120_000;
  for (const [id, agent] of Object.entries(sessions)) {
    started += 1000;
    await accessor.upsertSingleSession({
      id,
      name: agent,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date(started).toISOString(),
      lastActivity: at,
      agentHandle: agent,
      agentIdentifier: agent,
    } as Session);
  }
  return root;
}

/** Run one command as `caller`, through the daemon (`1`) or directly (`0`). */
async function run({ root, env }: Caller, warm: '0' | '1', args: string[]) {
  const argv = [...NODE, join(PKG, 'bin/cleo.js'), ...args];
  const child = spawn('/bin/sh', ['-c', NEUTRAL, 'neutral', ...argv], {
    cwd: root,
    env: { ...environment(), ...env, CLEO_WARM: warm },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const read = ['', '', '', ''];
  for (const fd of [1, 2, 3])
    child.stdio[fd]?.on('data', (chunk) => {
      read[fd] += chunk;
    });
  await once(child, 'close');
  const [, out = '', stderr = '', code = ''] = read;
  // Only the clocks and the request id may differ.
  const stdout = out
    .replace(/"requestId":"[^"]+"/, '"requestId":"<id>"')
    .replace(/"(timestamp|assessedAt)":"[^"]+"/g, '"$1":"<time>"')
    .replace(/"duration_ms":[0-9.]+/, '"duration_ms":0');
  return { code: Number(code), stdout, stderr };
}

/** Send a request by hand, as a client that may give up, and wait for the dispatch offer. */
async function offered({ root, env }: Caller, argv: string[]) {
  const paths = warmRunPaths(join(sandbox, 'home'), {});
  const request: WarmRequest = {
    v: WARM_PROTOCOL_VERSION,
    token: readFileSync(paths.token, 'utf8'),
    version: JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version,
    argv,
    cwd: root,
    env: { ...environment(), ...env },
    // Below init, like the callers of `run`.
    ppid: 1,
    ppidStart: 'now',
    stdoutIsTTY: false,
    stderrIsTTY: false,
  };
  const socket = connect(paths.socket);
  socket.on('error', () => {});
  socket.write(JSON.stringify(request) + '\n');
  const [offer]: Buffer[] = await once(socket, 'data');
  expect(offer?.[0]).toBe(WARM_FRAME_DISPATCH);
  return socket;
}

/** Rows the global store holds about memories it returned. */
async function globalRetrievals(): Promise<number> {
  const row = (await globalNativeDb())
    .prepare('SELECT count(*) AS n FROM main.brain_retrieval_log')
    .get();
  return Number(row?.['n']);
}

/** Let the next command tell the lead again. A caller hears the same notice only once. */
const forgetNotices = async ({ root }: Caller) =>
  (await getTaskAccessor(root)).setMetaValue('lead_binding_warning', {});

// CI always builds the CLI first: without it these tests fail there instead of skipping.
describe.skipIf(process.platform === 'win32' || (!BUILT && !process.env['CI']))(
  'callers that take turns through one warm daemon (T15847)',
  () => {
    beforeEach(() => {
      expect(BUILT, 'build the CLI first').toBe(true);
      sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-warm-callers-')));
      mkdirSync(join(sandbox, 'home'));
      vi.stubEnv('CLEO_HOME', join(sandbox, 'home'));
      vi.stubEnv('HOME', join(sandbox, 'home'));
      vi.stubEnv('CLEO_ROOT', undefined);
      vi.stubEnv('CLEO_DIR', undefined);
      const lead = {
        key: 'one',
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
          session: { cli: 'claude', session_id: 'elsewhere' },
        },
      };
      writeFileSync(
        join(sandbox, 'agentmbx'),
        `#!/bin/sh\n[ "$1 $2" = 'lead state' ] || exit 9\necho '${JSON.stringify(lead)}'\n`,
        { mode: 0o700 },
      );
    });

    afterEach(async () => {
      if (!BUILT) return;
      await closeAllDatabases();
      vi.unstubAllEnvs();
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    it('answers each caller as the direct CLI does', async () => {
      const LEAD = 'ses_20261227000000_lead00';
      const HELPER = 'ses_20261227000001_help00';
      const FIRST = 'ses_20261227000002_first0';
      const SECOND = 'ses_20261227000003_second';
      const PLAIN = 'ses_20261227000004_plain0';
      const one: Caller = {
        root: await project('one', { [LEAD]: 'lead' }),
        env: { CLEO_SESSION_ID: LEAD, CLEO_AGENT_ID: 'lead', CLAUDE_CODE_SESSION_ID: 'here' },
      };
      const two: Caller = {
        root: await project('two', { [HELPER]: 'helper' }),
        env: { CLEO_SESSION_ID: HELPER, CLEO_AGENT_ID: 'helper' },
      };
      const plain: Caller = {
        root: await project('plain', { [PLAIN]: 'plain' }),
        env: { CLEO_SESSION_ID: PLAIN, CLEO_AGENT_ID: 'plain' },
      };
      writeFileSync(
        join(plain.root, '.cleo/config.json'),
        JSON.stringify({ brain: { embedding: { enabled: false } } }),
      );
      const disputed: Caller = {
        root: await project('three', { [FIRST]: 'lead', [SECOND]: 'worker' }),
        env: { CLAUDE_CODE_SESSION_ID: 'shared' },
      };
      // As an older release left it: the second start moved the conversation without a word.
      const conversation = 'env:CLAUDE_CODE_SESSION_ID=shared';
      for (const id of [FIRST, SECOND])
        await bindTerminalToSession(id, disputed.root, [
          { key: conversation, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
          {
            key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${conversation}`,
            source: 'process',
            kind: 'harness',
          },
        ]);
      for (const caller of [one, two]) {
        const content = `Written in ${caller.root}`;
        const added = await run(caller, '0', [
          ...['docs', 'add', 'T1', '--slug', 'shared', '--type', 'note'],
          ...['--content', content],
        ]);
        expect(added.code, added.stdout + added.stderr).toBe(0);
      }

      const { state } = warmRunPaths(join(sandbox, 'home'), {});
      const daemon = spawn(NODE[0] ?? '', [...NODE.slice(1), join(PKG, 'bin/warm-daemon.js')], {
        cwd: sandbox,
        env: environment(),
        stdio: 'ignore',
      });
      const exited = once(daemon, 'exit');
      let served = 0;
      const servedIs = (count: number) =>
        vi.waitFor(() => expect(JSON.parse(readFileSync(state, 'utf8')).served).toBe(count), {
          timeout: 15_000,
          interval: 50,
        });
      try {
        await servedIs(0);
        const answers: string[] = [];
        /** What the direct CLI answers, once the daemon has given the same answer. */
        const same = async (caller: Caller, args: string[]) => {
          const label = `${args.join(' ')} in ${caller.root}`;
          await forgetNotices(caller);
          const direct = await run(caller, '0', args);
          await forgetNotices(caller);
          expect(await run(caller, '1', args), label).toEqual(direct);
          expect(direct.code, label).toBe(0);
          await servedIs(++served);
          return direct.stdout;
        };
        for (const args of [
          ['session', 'status'],
          ['docs', 'fetch', 'shared'],
          ['briefing'],
          ['session', 'status'],
        ])
          for (const caller of [one, two]) answers.push(await same(caller, args));
        // The reminder is the lead's alone, and the same name holds each project's own text.
        expect(answers.map((text) => text.includes('W_LEAD_NOT_RECORDED'))).toEqual(
          answers.map((_, i) => i % 2 === 0),
        );
        expect(answers[2]).toContain(`Written in ${one.root}`);
        expect(answers[3]).toContain(`Written in ${two.root}`);

        // Whoever asked before, the caller's own config decides about the embedding provider.
        for (const caller of [plain, one, plain, two, two]) {
          const vectors =
            caller === plain ? 'no embedding provider' : 'no embeddings stored for model';
          expect(await same(caller, ['briefing'])).toContain(
            `Vector search unavailable (${vectors}`,
          );
        }

        // Memory: each project has its own, and a global lesson reaches both.
        const remember = async (caller: Caller, title: string, ...flags: string[]) => {
          const args = ['memory', 'observe', `${title}, as seen`, '--title', title, ...flags];
          const saved = await run(caller, '0', args);
          expect(saved.code, saved.stdout + saved.stderr).toBe(0);
        };
        const search = ['memory', 'find', 'quokka'];
        const find = async (caller: Caller) => {
          const { data } = JSON.parse(await same(caller, search));
          const hits: { id: string; title: string }[] = data.results;
          expect(data.globalRetrieval).toBe('recorded');
          return { ids: hits.map((hit) => hit.id), titles: hits.map((hit) => hit.title).sort() };
        };
        await remember(one, 'Quokka habits in one');
        await remember(two, 'Quokka habits in two');
        await remember(one, 'Quokka rule for all', '--type', 'lesson');
        const { ids, titles } = await find(one);
        expect(titles).toEqual(['Quokka habits in one', 'Quokka rule for all']);
        expect((await find(two)).titles).toEqual(['Quokka habits in two', 'Quokka rule for all']);
        const fetched = JSON.parse(await same(one, ['memory', 'fetch', ...ids]));
        expect(fetched.data).toMatchObject({ notFound: [], globalRetrieval: 'recorded' });
        expect(fetched.data.results).toHaveLength(2);
        // Another process writes between two answers of the daemon.
        await remember(two, 'Quokka sleep in two');
        expect((await find(two)).titles).toContain('Quokka sleep in two');

        // Whoever gives up before accepting ran nothing. After that it ran, and counted, once.
        const counted = await globalRetrievals();
        (await offered(one, search)).destroy();
        await same(one, ['docs', 'fetch', 'shared']);
        expect(await globalRetrievals()).toBe(counted);
        const gone = await offered(one, search);
        gone.write('+', () => gone.destroy());
        await servedIs(++served);
        expect(await globalRetrievals()).toBe(counted + 1);
        await find(one); // once directly and once through the daemon
        expect(await globalRetrievals()).toBe(counted + 3);

        const status = await run(disputed, '0', ['session', 'status']);
        expect(status.stdout).toContain('W_SESSION_DISPUTED');
        expect(await run(disputed, '1', ['session', 'status'])).toEqual(status);
        await servedIs(served);

        // The daemon still holds the global store it answered from.
        await closeAllDatabases();
        const store = join(sandbox, 'home/cleo.db');
        writeFileSync(store, Buffer.alloc(statSync(store).size, 0xa5));
        const refused = await run(two, '0', ['docs', 'fetch', 'shared']);
        expect(refused.code).not.toBe(0);
        expect(refused.stdout + refused.stderr).toContain('E_DB_CORRUPT');
        expect(await run(two, '1', ['docs', 'fetch', 'shared'])).toEqual(refused);
        await servedIs(served);
      } finally {
        daemon.kill('SIGKILL');
        await exited;
      }
    }, 240_000);
  },
);
