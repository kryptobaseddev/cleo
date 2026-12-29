/**
 * End-to-end verification tests for all 6 live CLEO Studio defects (T15314):
 *
 *   AC1 — /api/nexus/*, /api/search, and /code/flows query active project cleo.db
 *         code-graph tables (symbols, communities, flows) instead of empty global cleo.db.
 *   AC2 — Conduit queries read conduit_messages from project cleo.db (never conduit.db)
 *         and substrate 400 error text contains zero signaldock references.
 *   AC3 — POST /api/project/doctor and POST /api/project/gc target valid commands from
 *         command-manifest.ts.
 *   AC4 — All mutating /api/** routes (/api/memory/*, /api/credentials*, /api/setup/*,
 *         /api/project/*, /api/tasks/*) reject cross-origin requests via hooks.server.ts.
 *   AC5 — SSE handlers (/api/tasks/events and /api/brain/stream) deterministically close
 *         every real SQLite handle per tick and on client disconnect (zero leaks).
 *   AC6 — Studio _dispatch.ts, cleo web, and cleo tui share DEFAULT_GATEWAY_PORT (7777),
 *         and the primary Vault tab exposes /keys.
 *
 * @task T15314
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  DEFAULT_GATEWAY_URL,
} from '@cleocode/contracts/gateway/defaults.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '@cleocode/core/store/dual-scope-db';
import { closeAllDatabases } from '@cleocode/core/store/sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as connections from '$lib/server/db/connections.js';
import type { ProjectContext } from '$lib/server/project-context.js';
import { runCleoCli } from '$lib/server/spawn-cli.js';
import { handle } from '../../../hooks.server.js';
import { studioNavigation } from '../../../lib/navigation.js';
import { load as loadFlows } from '../../code/flows/+page.server.js';
import { GET as getBrainStream } from '../brain/stream/+server.js';
import { GET as getSubstrate } from '../brain/substrate/[name]/+server.js';
import { GET as getNexusMacro } from '../nexus/+server.js';
import { GET as getNexusCommunity } from '../nexus/community/[id]/+server.js';
import { GET as getNexusSearch } from '../nexus/search/+server.js';
import { GET as getNexusSymbol } from '../nexus/symbol/[name]/+server.js';
import { POST as postProjectDoctor } from '../project/doctor/+server.js';
import { POST as postProjectGc } from '../project/gc/+server.js';
import { GET as getCrossSearch } from '../search/+server.js';
import { resolveGatewayBaseUrl } from '../tasks/_dispatch.js';
import { GET as getTasksEvents } from '../tasks/events/+server.js';

// Sign-in and Host check have their own tests (T16144, access.test.ts).
vi.mock('$app/environment', () => ({ dev: false }));
vi.mock('$lib/server/access.js', () => ({ guardAccess: () => undefined }));

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..');

interface FixtureEnv {
  root: string;
  projectCtx: ProjectContext;
  projectDbPath: string;
  globalDbPath: string;
}

/**
 * Provision an isolated global cleo.db (empty graph tables) + analyzed project
 * cleo.db (populated nexus_nodes, nexus_relations, conduit_messages, tasks_tasks).
 */
async function createAnalyzedFixture(): Promise<FixtureEnv> {
  const root = mkdtempSync(join(tmpdir(), 'studio-t15314-'));
  const globalHome = join(root, 'global-home');
  const projectPath = join(root, 'analyzed-proj');
  mkdirSync(globalHome, { recursive: true });
  mkdirSync(join(projectPath, '.cleo'), { recursive: true });

  vi.stubEnv('CLEO_HOME', globalHome);
  vi.stubEnv('CLEO_ROOT', projectPath);
  vi.stubEnv('CLEO_DIR', join(projectPath, '.cleo'));

  const globalDbPath = join(globalHome, 'cleo.db');
  const projectDbPath = join(projectPath, '.cleo', 'cleo.db');

  // Open global DB (nexus_nodes stays intentionally empty to catch global reads!)
  const globalHandle = await openDualScopeDbAtPath('global', globalDbPath);
  getDualScopeNativeDb(globalHandle)
    .prepare(
      `INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name)
       VALUES (?, ?, ?, ?)`,
    )
    .run('proj-analyzed', 'proj-analyzed', projectPath, 'Analyzed Fixture');

  writeFileSync(
    join(projectPath, '.cleo', 'project-info.json'),
    JSON.stringify({ projectId: 'proj-analyzed', projectHash: 'proj-analyzed' }),
  );

  // Open project DB and seed analyzed code-graph + conduit + tasks rows
  const projHandle = await openDualScopeDbAtPath('project', projectDbPath);
  const native = getDualScopeNativeDb(projHandle);

  native.exec(`
    INSERT INTO nexus_nodes (id, kind, label, name, file_path, start_line, language, is_exported, community_id)
    VALUES
      ('comm_0', 'community', 'Auth Core', 'Auth Core', NULL, NULL, NULL, 0, NULL),
      ('comm_1', 'community', 'Billing Core', 'Billing Core', NULL, NULL, NULL, 0, NULL),
      ('src/auth.ts::handleLogin', 'function', 'handleLogin', 'handleLogin', 'src/auth.ts', 12, 'typescript', 1, 'comm_0'),
      ('src/auth.ts::verifyToken', 'function', 'verifyToken', 'verifyToken', 'src/auth.ts', 42, 'typescript', 1, 'comm_0'),
      ('src/billing.ts::chargeInvoice', 'function', 'chargeInvoice', 'chargeInvoice', 'src/billing.ts', 8, 'typescript', 1, 'comm_1'),
      ('process:login-flow', 'process', 'Login Flow', 'Login Flow', NULL, NULL, NULL, 0, NULL);

    INSERT INTO nexus_relations (id, source_id, target_id, type, confidence, step)
    VALUES
      ('rel-1', 'src/auth.ts::handleLogin', 'process:login-flow', 'entry_point_of', 1.0, 0),
      ('rel-2', 'src/auth.ts::handleLogin', 'src/auth.ts::verifyToken', 'calls', 0.95, 1),
      ('rel-3', 'src/auth.ts::verifyToken', 'src/billing.ts::chargeInvoice', 'calls', 0.9, 2);

    INSERT INTO conduit_conversations (id, participants)
    VALUES ('conv-1', '["agent-a","agent-b"]');

    INSERT INTO conduit_messages (id, conversation_id, from_agent_id, to_agent_id, content, created_at)
    VALUES
      ('msg-1', 'conv-1', 'agent-a', 'agent-b', 'Hello from project cleo.db', '2026-12-20T00:00:00.000Z');

    INSERT INTO tasks_tasks (id, title, status, priority, type)
    VALUES
      ('T1', 'Fixture task', 'pending', 'medium', 'task');
  `);

  await closeAllDatabases();
  _resetDualScopeDbCache();

  const projectCtx: ProjectContext = {
    projectId: 'proj-analyzed',
    name: 'Analyzed Fixture',
    projectPath,
    tasksDbPath: projectDbPath,
    brainDbPath: projectDbPath,
    tasksDbExists: true,
    brainDbExists: true,
  };

  return { root, projectCtx, projectDbPath, globalDbPath };
}

describe('T15314 — CLEO Studio live defects & gateway port unification', () => {
  let fixture: FixtureEnv | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await closeAllDatabases();
    _resetDualScopeDbCache();
    vi.unstubAllEnvs();
    if (fixture) {
      rmSync(fixture.root, { recursive: true, force: true });
      fixture = null;
    }
  });

  // -------------------------------------------------------------------------
  // AC1: /api/nexus/*, /api/search, and /code/flows query project cleo.db
  // -------------------------------------------------------------------------

  describe('AC1: code-graph endpoints read active project cleo.db', () => {
    it('returns populated communities, symbols, ego networks, search hits, and flows from project cleo.db', async () => {
      fixture = await createAnalyzedFixture();
      const locals = { projectCtx: fixture.projectCtx };

      // 1. GET /api/nexus — communities + cross-community edges
      const macroRes = await getNexusMacro({
        locals,
        url: new URL('http://localhost/api/nexus'),
      } as Parameters<typeof getNexusMacro>[0]);
      expect(macroRes.status).toBe(200);
      const macro = (await macroRes.json()) as {
        communities: Array<{ id: string; size: number }>;
        edges: Array<{ source: string; target: string; weight: number }>;
        totalNodes: number;
        totalRelations: number;
      };
      expect(macro.totalNodes).toBe(6);
      expect(macro.totalRelations).toBe(3);
      expect(macro.communities.map((c) => c.id)).toContain('comm_0');
      expect(macro.communities.map((c) => c.id)).toContain('comm_1');
      expect(macro.edges.length).toBeGreaterThanOrEqual(1);

      // 2. GET /api/nexus/community/[id]
      const commRes = await getNexusCommunity({
        locals,
        params: { id: 'comm_0' },
      } as Parameters<typeof getNexusCommunity>[0]);
      expect(commRes.status).toBe(200);
      const comm = (await commRes.json()) as {
        communityId: string;
        nodes: Array<{ label: string }>;
        edges: Array<{ type: string }>;
      };
      expect(comm.communityId).toBe('comm_0');
      expect(comm.nodes.map((n) => n.label)).toEqual(
        expect.arrayContaining(['handleLogin', 'verifyToken']),
      );
      expect(comm.edges.length).toBe(1);

      // 3. GET /api/nexus/search
      const nexusSearchRes = await getNexusSearch({
        locals,
        url: new URL('http://localhost/api/nexus/search?q=handleLogin'),
      } as Parameters<typeof getNexusSearch>[0]);
      expect(nexusSearchRes.status).toBe(200);
      const nexusHits = (await nexusSearchRes.json()) as Array<{ label: string }>;
      expect(nexusHits.some((h) => h.label === 'handleLogin')).toBe(true);

      // 4. GET /api/nexus/symbol/[name]
      const symRes = await getNexusSymbol({
        locals,
        params: { name: 'handleLogin' },
      } as Parameters<typeof getNexusSymbol>[0]);
      expect(symRes.status).toBe(200);
      const ego = (await symRes.json()) as {
        center: string;
        nodes: Array<{ label: string; hop: number }>;
        edges: Array<{ type: string }>;
      };
      expect(ego.center).toBe('src/auth.ts::handleLogin');
      expect(ego.nodes.some((n) => n.label === 'verifyToken' && n.hop === 1)).toBe(true);
      expect(ego.nodes.some((n) => n.label === 'chargeInvoice' && n.hop === 2)).toBe(true);

      // 5. GET /api/search (scope=current and scope=all)
      for (const scope of ['current', 'all'] as const) {
        const searchRes = await getCrossSearch({
          locals,
          url: new URL(`http://localhost/api/search?q=verify&scope=${scope}`),
        } as Parameters<typeof getCrossSearch>[0]);
        expect(searchRes.status).toBe(200);
        const envelope = (await searchRes.json()) as {
          success: boolean;
          data: { results: Array<{ name: string; projectId: string }>; totalHits: number };
        };
        expect(envelope.success).toBe(true);
        expect(envelope.data.totalHits).toBeGreaterThanOrEqual(1);
        expect(envelope.data.results[0]?.name).toBe('verifyToken');
        expect(envelope.data.results[0]?.projectId).toBe('proj-analyzed');
      }

      // 6. /code/flows load
      const flowsData = await loadFlows({
        locals,
      } as Parameters<typeof loadFlows>[0]);
      expect(flowsData).toBeDefined();
      expect(flowsData!.empty).toBe(false);
      expect(flowsData!.hasProcesses).toBe(true);
      expect(flowsData!.flows.some((f) => f.label === 'handleLogin')).toBe(true);
      expect(flowsData!.nodes.length).toBeGreaterThanOrEqual(2);
    });
  });

  // -------------------------------------------------------------------------
  // AC2: conduit queries read project cleo.db & zero signaldock in 400 error
  // -------------------------------------------------------------------------

  describe('AC2: conduit reads project cleo.db and substrate error omits signaldock', () => {
    it('reads conduit_messages from project cleo.db when conduit.db does not exist', async () => {
      fixture = await createAnalyzedFixture();
      expect(existsSync(join(fixture.projectCtx.projectPath, '.cleo', 'conduit.db'))).toBe(false);

      const status = connections.getDbStatus(fixture.projectCtx);
      expect(status.conduit).toBe(true);
      expect(status.conduitPath).toBe(fixture.projectDbPath);
      expect(status.conduitPath).not.toContain('conduit.db');

      const db = connections.getConduitDb(fixture.projectCtx);
      expect(db).not.toBeNull();
      try {
        const row = db!
          .prepare('SELECT id, content FROM conduit_messages WHERE id = ?')
          .get('msg-1') as { id: string; content: string } | undefined;
        expect(row).toEqual({ id: 'msg-1', content: 'Hello from project cleo.db' });
      } finally {
        connections.closeDbHandle(db);
      }
    });

    it('returns 400 on unknown substrate with agent-registry and zero signaldock references', async () => {
      fixture = await createAnalyzedFixture();
      const res = await getSubstrate({
        locals: { projectCtx: fixture.projectCtx },
        params: { name: 'bogus' },
        url: new URL('http://localhost/api/brain/substrate/bogus'),
      } as Parameters<typeof getSubstrate>[0]);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain('agent-registry');
      expect(body.error.toLowerCase()).not.toContain('signaldock');
    });
  });

  // -------------------------------------------------------------------------
  // AC3 + Review Findings (1), (3), (4): real POST /api/project/doctor and
  // POST /api/project/gc execution + global ~/.claude/projects safety
  // -------------------------------------------------------------------------

  describe('AC3: real POST /api/project/doctor and POST /api/project/gc endpoints', () => {
    function configureRealCleoBin(): void {
      const builtEntry = join(REPO_ROOT, 'packages/cleo/dist/cli/index.js');
      const repoBin = join(REPO_ROOT, 'packages/cleo/bin/cleo.js');
      if (existsSync(builtEntry) && existsSync(repoBin)) {
        vi.stubEnv('CLEO_BIN', repoBin);
      }
    }

    it('declares doctor and gc in command-manifest.ts and returns 200 with structured results from real CLI execution while leaving ~/.claude/projects untouched', async () => {
      const manifestSource = readFileSync(
        join(REPO_ROOT, 'packages/cleo/src/cli/generated/command-manifest.ts'),
        'utf8',
      );
      expect(manifestSource).toMatch(/name:\s*'doctor'/);
      expect(manifestSource).toMatch(/name:\s*'gc'/);

      fixture = await createAnalyzedFixture();
      configureRealCleoBin();

      // Isolate HOME and TMPDIR with an aged fake ~/.claude/projects transcript
      // that `cleo gc run` would otherwise prune.
      const fakeHome = join(fixture.root, 'fake-home');
      const fakeTmp = join(fixture.root, 'fake-tmp');
      const fakeSessionDir = join(fakeHome, '.claude', 'projects', 'user-project', 'session-old');
      const fakeTranscript = join(fakeSessionDir, 'transcript.jsonl');
      mkdirSync(fakeSessionDir, { recursive: true });
      mkdirSync(fakeTmp, { recursive: true });
      writeFileSync(fakeTranscript, '{"type":"user","content":"preserve me"}\n');
      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      utimesSync(fakeTranscript, ninetyDaysAgo, ninetyDaysAgo);
      utimesSync(fakeSessionDir, ninetyDaysAgo, ninetyDaysAgo);

      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('TMPDIR', fakeTmp);

      const locals = { projectCtx: fixture.projectCtx };

      // 1. Real POST /api/project/doctor returns 200 with structured health checks
      const doctorRes = await postProjectDoctor({
        request: new Request('http://localhost:3456/api/project/doctor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        locals,
      } as Parameters<typeof postProjectDoctor>[0]);
      expect(doctorRes.status).toBe(200);
      const doctorBody = (await doctorRes.json()) as {
        success: boolean;
        data?: { checks?: unknown[]; overall?: string };
      };
      expect(doctorBody.success).toBe(true);
      expect(Array.isArray(doctorBody.data?.checks)).toBe(true);

      // 2. Real POST /api/project/gc returns 200 with read-only structured report
      //    and never deletes anything in ~/.claude/projects
      const gcRes = await postProjectGc({
        request: new Request('http://localhost:3456/api/project/gc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        locals,
      } as Parameters<typeof postProjectGc>[0]);
      expect(gcRes.status).toBe(200);
      const gcBody = (await gcRes.json()) as {
        success: boolean;
        data?: {
          readOnly?: boolean;
          disk?: { totalBytes: number; items: unknown[] };
          ram?: { totalBytes: number; items: unknown[] };
          stale?: { totalBytes: number; items: unknown[] };
        };
      };
      expect(gcBody.success).toBe(true);
      expect(gcBody.data?.readOnly).toBe(true);
      expect(gcBody.data?.disk).toBeDefined();
      expect(gcBody.data?.ram).toBeDefined();
      expect(gcBody.data?.stale).toBeDefined();
      expect(existsSync(fakeTranscript)).toBe(true);

      // 3. Attempting destructive live GC (`dryRun: false`) is refused with 400
      //    and leaves ~/.claude/projects completely untouched
      const liveGcRes = await postProjectGc({
        request: new Request('http://localhost:3456/api/project/gc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dryRun: false }),
        }),
        locals,
      } as Parameters<typeof postProjectGc>[0]);
      expect(liveGcRes.status).toBe(400);
      const liveGcBody = (await liveGcRes.json()) as {
        success: boolean;
        error?: { code: string };
      };
      expect(liveGcBody.success).toBe(false);
      expect(liveGcBody.error?.code).toBe('E_GC_LIVE_UNSUPPORTED');
      expect(existsSync(fakeTranscript)).toBe(true);
      expect(readFileSync(fakeTranscript, 'utf8')).toContain('preserve me');
    });

    it('rejects unregistered doctor paths and handles spawn errors cleanly without crashing or hanging', async () => {
      fixture = await createAnalyzedFixture();
      const locals = { projectCtx: fixture.projectCtx };

      const badPathRes = await postProjectDoctor({
        request: new Request('http://localhost:3456/api/project/doctor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: join(fixture.root, 'does-not-exist-anywhere') }),
        }),
        locals,
      } as Parameters<typeof postProjectDoctor>[0]);
      expect(badPathRes.status).toBe(400);
      const badPathBody = (await badPathRes.json()) as {
        success: boolean;
        error?: { code: string };
      };
      expect(badPathBody.success).toBe(false);
      expect(badPathBody.error?.code).toBe('E_UNREGISTERED_PROJECT');

      // Direct spawn-cli failure modes: nonexistent cwd + nonexistent binary
      const missingCwd = await runCleoCli(['doctor', '--json'], {
        cwd: join(fixture.root, 'no-such-cwd'),
      });
      expect(missingCwd.ok).toBe(false);
      expect(missingCwd.exitCode).toBe(-1);
      expect(missingCwd.stderr).toContain('does not exist');

      vi.stubEnv('CLEO_BIN', join(fixture.root, 'no-such-cleo-bin'));
      const missingBin = await runCleoCli(['doctor', '--json'], {
        cwd: fixture.projectCtx.projectPath,
      });
      expect(missingBin.ok).toBe(false);
      expect(missingBin.exitCode).toBe(-1);
      expect(missingBin.stderr).toContain('Failed to spawn');
    });
  });

  // -------------------------------------------------------------------------
  // AC4: hooks.server.ts same-origin guard covers ALL mutating /api/** routes
  // -------------------------------------------------------------------------

  describe('AC4: hooks.server.ts rejects cross-origin mutations on all /api/** routes', () => {
    const guardedMutations: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/api/memory/observe' },
      { method: 'POST', path: '/api/memory/decision-store' },
      { method: 'POST', path: '/api/memory/learning-store' },
      { method: 'POST', path: '/api/memory/pattern-store' },
      { method: 'POST', path: '/api/memory/verify' },
      { method: 'POST', path: '/api/credentials' },
      { method: 'DELETE', path: '/api/credentials/openai/default' },
      { method: 'POST', path: '/api/setup/section/harness' },
      { method: 'POST', path: '/api/project/doctor' },
      { method: 'POST', path: '/api/project/gc' },
      { method: 'POST', path: '/api/tasks' },
      { method: 'PATCH', path: '/api/tasks/T1' },
      { method: 'PUT', path: '/api/custom/mutation' },
    ];

    function makeHookEvent(
      path: string,
      method: string,
      headers: Record<string, string> = {},
    ): Parameters<typeof handle>[0]['event'] {
      const url = new URL(`http://localhost:3456${path}`);
      return {
        cookies: {
          get: () => undefined,
          set: () => undefined,
        },
        locals: {},
        url,
        request: new Request(url.toString(), { method, headers }),
      } as unknown as Parameters<typeof handle>[0]['event'];
    }

    it('rejects cross-origin and headerless mutations with 403 E_CROSS_ORIGIN', async () => {
      fixture = await createAnalyzedFixture();
      const resolveOk = vi.fn(async () => new Response('ok', { status: 200 }));

      for (const { method, path } of guardedMutations) {
        const crossOriginRes = await handle({
          event: makeHookEvent(path, method, { origin: 'https://evil.example.com' }),
          resolve: resolveOk,
        });
        expect(crossOriginRes.status, `${method} ${path} (evil origin)`).toBe(403);
        const body = (await crossOriginRes.json()) as {
          success: boolean;
          error: { code: string };
        };
        expect(body.success).toBe(false);
        expect(body.error.code).toBe('E_CROSS_ORIGIN');

        const headerlessRes = await handle({
          event: makeHookEvent(path, method),
          resolve: resolveOk,
        });
        expect(headerlessRes.status, `${method} ${path} (no origin/referer)`).toBe(403);

        const schemeCrossRes = await handle({
          event: makeHookEvent(path, method, { origin: 'https://localhost:3456' }),
          resolve: resolveOk,
        });
        expect(schemeCrossRes.status, `${method} ${path} (https->http scheme cross)`).toBe(403);
      }

      expect(resolveOk).not.toHaveBeenCalled();
    });

    it('allows same-origin mutations and GET requests without Origin', async () => {
      fixture = await createAnalyzedFixture();
      const resolveOk = vi.fn(async () => new Response('ok', { status: 200 }));

      const sameOriginPost = await handle({
        event: makeHookEvent('/api/credentials', 'POST', { origin: 'http://localhost:3456' }),
        resolve: resolveOk,
      });
      expect(sameOriginPost.status).toBe(200);

      const getHealth = await handle({
        event: makeHookEvent('/api/health', 'GET'),
        resolve: resolveOk,
      });
      expect(getHealth.status).toBe(200);
      expect(resolveOk).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------------
  // AC5: Automated SQLite handle leak tests for SSE handlers
  // -------------------------------------------------------------------------

  describe('AC5: SSE handlers deterministically close real SQLite handles (zero leaks)', () => {
    it('/api/tasks/events opens and closes every SQLite handle across poll ticks and disconnect', async () => {
      fixture = await createAnalyzedFixture();
      vi.useFakeTimers();

      const openedHandles: DatabaseSync[] = [];
      const origGetTasksDb = connections.getTasksDb;
      vi.spyOn(connections, 'getTasksDb').mockImplementation((ctx) => {
        const db = origGetTasksDb(ctx);
        if (db) openedHandles.push(db);
        return db;
      });

      const controller = new AbortController();
      const req = new Request('http://localhost/api/tasks/events', {
        signal: controller.signal,
      });
      const res = (await getTasksEvents({
        locals: { projectCtx: fixture.projectCtx },
        request: req,
      } as Parameters<typeof getTasksEvents>[0])) as Response;

      const reader = res.body!.getReader();
      await reader.read(); // connected event

      // Run 4 poll ticks (4 * 2000 ms)
      await vi.advanceTimersByTimeAsync(8_200);
      expect(openedHandles.length).toBeGreaterThanOrEqual(4);
      expect(openedHandles.every((db) => !db.isOpen)).toBe(true);

      // Disconnect and verify no further handles are opened
      const openedAtDisconnect = openedHandles.length;
      controller.abort();
      await reader.cancel();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(openedHandles.length).toBe(openedAtDisconnect);
      expect(openedHandles.every((db) => !db.isOpen)).toBe(true);
    });

    it('/api/brain/stream opens and closes every SQLite handle across init, ticks, and disconnect', async () => {
      fixture = await createAnalyzedFixture();
      vi.useFakeTimers();

      const openedHandles: DatabaseSync[] = [];
      const wrapGetter = <
        T extends (ctx: ProjectContext) => ReturnType<typeof connections.getTasksDb>,
      >(
        fn: T,
      ) => {
        return (ctx: ProjectContext) => {
          const db = fn(ctx);
          if (db) openedHandles.push(db);
          return db;
        };
      };

      const origBrain = connections.getBrainDb;
      const origTasks = connections.getTasksDb;
      const origConduit = connections.getConduitDb;
      vi.spyOn(connections, 'getBrainDb').mockImplementation(wrapGetter(origBrain));
      vi.spyOn(connections, 'getTasksDb').mockImplementation(wrapGetter(origTasks));
      vi.spyOn(connections, 'getConduitDb').mockImplementation(wrapGetter(origConduit));

      const controller = new AbortController();
      const req = new Request('http://localhost/api/brain/stream', {
        signal: controller.signal,
      });
      const res = (await getBrainStream({
        locals: { projectCtx: fixture.projectCtx },
        request: req,
      } as Parameters<typeof getBrainStream>[0])) as Response;

      const reader = res.body!.getReader();
      await reader.read(); // hello event

      // Run 3 poll ticks (3 * 1000 ms): 3 init handles + 4 handles/tick = 15 handles
      await vi.advanceTimersByTimeAsync(3_100);
      expect(openedHandles.length).toBeGreaterThanOrEqual(15);
      expect(openedHandles.every((db) => !db.isOpen)).toBe(true);

      const openedAtDisconnect = openedHandles.length;
      controller.abort();
      await reader.cancel();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(openedHandles.length).toBe(openedAtDisconnect);
      expect(openedHandles.every((db) => !db.isOpen)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // AC6: Unified default gateway port constant + /keys under Vault
  // -------------------------------------------------------------------------

  describe('AC6: shared gateway port constant and /keys navigation', () => {
    it('unifies Studio _dispatch.ts, cleo web, and cleo tui on @cleocode/contracts/gateway/defaults.js', () => {
      expect(DEFAULT_GATEWAY_PORT).toBe(7777);
      expect(DEFAULT_GATEWAY_HOST).toBe('127.0.0.1');
      expect(DEFAULT_GATEWAY_URL).toBe('http://127.0.0.1:7777');

      vi.stubEnv('CLEO_GATEWAY_URL', '');
      expect(resolveGatewayBaseUrl()).toBe(DEFAULT_GATEWAY_URL);
      expect(resolveGatewayBaseUrl()).not.toContain('7421');

      const dispatchSrc = readFileSync(
        join(REPO_ROOT, 'packages/studio/src/routes/api/tasks/_dispatch.ts'),
        'utf8',
      );
      const webSrc = readFileSync(join(REPO_ROOT, 'packages/cleo/src/cli/commands/web.ts'), 'utf8');
      const cockpitSrc = readFileSync(
        join(REPO_ROOT, 'packages/cleo/src/cli/lib/tui/cockpit.ts'),
        'utf8',
      );

      for (const src of [dispatchSrc, webSrc, cockpitSrc]) {
        expect(src).toContain('@cleocode/contracts/gateway/defaults.js');
      }
    });

    it('reaches provider keys from Vault and keeps Vault active on a direct /keys link', () => {
      const main = studioNavigation('/tasks').main;
      const vault = main.find((item) => item.label === 'Vault');
      expect(vault?.href).toBe('/settings/vault');
      expect(main.some((item) => item.href === '/keys')).toBe(false);
      const keys = studioNavigation(vault?.href ?? '').section.find(
        (item) => item.href === '/keys',
      );
      expect(keys?.label).toBe('Provider keys');
      const opened = studioNavigation('/keys');
      expect(opened.main.filter((item) => item.active)).toMatchObject([{ label: 'Vault' }]);
      expect(opened.section.filter((item) => item.active)).toMatchObject([{ href: '/keys' }]);
    });
  });
});
