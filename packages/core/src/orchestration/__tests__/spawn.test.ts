/**
 * Tests for the canonical {@link composeSpawnPayload} composer (T889 / W3-1).
 *
 * Verifies:
 *  - Full `SpawnPayload` shape for tier 0/1/2.
 *  - `harnessHint: 'claude-code'` → dedupSavedChars = DEDUP_EMBED_CHARS.
 *  - `harnessHint: 'generic'` → dedupSavedChars = 0.
 *  - `role: 'worker'` with no AC.files → atomicity.allowed = false.
 *  - `role: 'worker'` with ≤ MAX_WORKER_FILES → atomicity.allowed = true.
 *  - Integration: real W2-3 install → W2-4 resolve → composer populates
 *    `resolvedAgent` with tier-sourced metadata.
 *
 * No mocks: every test uses the real SQLite registry + filesystem fixtures.
 *
 * @task T889 / T891 / W3-1
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Task } from '@cleocode/contracts';
import { ThinAgentViolationError } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../../__tests__/test-cleanup.js';
import { DEDUP_EMBED_CHARS } from '../harness-hint.js';
import { composeSpawnPayload } from '../spawn.js';

// ---------------------------------------------------------------------------
// Fixtures — match the agent-resolver.test.ts harness
// ---------------------------------------------------------------------------

const FIXTURE_WORKER_CANT = `---
kind: agent
version: 1
---

agent fixture-worker:
  role: worker
  parent: cleo-prime
  description: "Worker fixture."
  prompt: "You are fixture-worker."
  skills: ["ct-cleo"]
`;

const FIXTURE_LEAD_CANT = `---
kind: agent
version: 1
---

agent fixture-lead:
  role: lead
  parent: cleo-prime
  description: "Lead fixture."
  prompt: "You are fixture-lead."
  skills: ["ct-cleo"]
`;

interface TmpEnv {
  cleoHome: string;
  projectRoot: string;
  dbPath: string;
  globalCantDir: string;
  projectCantDir: string;
  openDb: () => DatabaseSync;
  cleanup: () => Promise<void>;
}

async function makeTmpEnv(suffix: string): Promise<TmpEnv> {
  const base = mkdtempSync(join(tmpdir(), `cleo-w3-1-${suffix}-`));
  const cleoHome = join(base, 'cleo-home');
  const projectRoot = join(base, 'project');
  const globalCantDir = join(base, 'global-cant-agents');
  const projectCantDir = join(projectRoot, '.cleo', 'cant', 'agents');

  mkdirSync(cleoHome, { recursive: true });
  mkdirSync(projectCantDir, { recursive: true });
  mkdirSync(globalCantDir, { recursive: true });

  writeFileSync(join(cleoHome, 'machine-key'), Buffer.alloc(32, 0xab), { mode: 0o600 });
  writeFileSync(join(cleoHome, 'global-salt'), Buffer.alloc(32, 0xcd), { mode: 0o600 });

  vi.doMock('../../paths.js', async () => {
    const actual = await vi.importActual<typeof import('../../paths.js')>('../../paths.js');
    return {
      ...actual,
      getCleoHome: () => cleoHome,
      getCleoGlobalCantAgentsDir: () => globalCantDir,
    };
  });

  const { ensureGlobalAgentRegistryDb, _resetGlobalAgentRegistryDb_TESTING_ONLY } = await import(
    '../../store/agent-registry-store.js'
  );
  const { awaitBackgroundOps } = await import('../../store/background-ops.js');
  _resetGlobalAgentRegistryDb_TESTING_ONLY();
  await ensureGlobalAgentRegistryDb();

  const dbPath = join(cleoHome, 'cleo.db'); // E6-L5 (T11525): signaldock consolidated into GLOBAL cleo.db

  // Regression assertion (flaky `no such table: agent_registry_skills`, fixed by
  // routing ensureGlobalAgentRegistryDb through openDualScopeDbAtPath('global',
  // dbPath) so the migration always lands at THIS resolved path — not a stale
  // mock generation of getCleoHome). If the consolidated migration ran against a
  // divergent path, the table is absent here and we fail with a clear message
  // instead of a cryptic seed error 100 lines later.
  {
    const verify = new DatabaseSync(dbPath);
    const skillsTable = verify
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_registry_skills'")
      .get() as { name: string } | undefined;
    verify.close();
    if (!skillsTable) {
      throw new Error(
        `makeTmpEnv: ensureGlobalAgentRegistryDb() did not create agent_registry_skills at ` +
          `${dbPath} — the consolidated global migration resolved to a divergent path ` +
          `(regression: dual-scope path divergence under vi.doMock churn).`,
      );
    }
  }

  // Seed the skills catalog so junction writes succeed.
  const seedDb = new DatabaseSync(dbPath);
  seedDb.exec('PRAGMA foreign_keys = ON');
  const nowIso = new Date().toISOString();
  seedDb
    .prepare(
      `INSERT OR IGNORE INTO agent_registry_skills (id, slug, name, description, category, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('skill-ct-cleo', 'ct-cleo', 'CT CLEO', 'CLEO task protocol', 'core', nowIso);
  seedDb.close();

  const openDb = (): DatabaseSync => {
    const d = new DatabaseSync(dbPath);
    d.exec('PRAGMA foreign_keys = ON');
    d.exec('PRAGMA journal_mode = WAL');
    return d;
  };
  // Drain this registry's background work (the resolver's dispatch trace
  // opens the project store) before the next test's vi.resetModules: a
  // straggler crossing it loads a second dual-scope-db into the fresh registry
  // mid-import and the next test sees it uninitialised (T13313).
  const cleanup = async (): Promise<void> => {
    await awaitBackgroundOps();
    _resetGlobalAgentRegistryDb_TESTING_ONLY();
    removeTempDirSync(base);
  };
  return {
    cleoHome,
    projectRoot,
    dbPath,
    globalCantDir,
    projectCantDir,
    openDb,
    cleanup,
  };
}

function writeSource(dir: string, filename: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, filename);
  writeFileSync(p, body, 'utf8');
  return p;
}

// Install a single .cant at the global tier so the resolver finds it.
async function installFixture(
  db: DatabaseSync,
  env: TmpEnv,
  filename: string,
  body: string,
): Promise<void> {
  const { installAgentFromCant } = await import('../../store/agent-install.js');
  const src = writeSource(join(env.projectRoot, 'sources'), filename, body);
  installAgentFromCant(db, {
    cantSource: src,
    targetTier: 'global',
    installedFrom: 'seed',
    globalCantDir: env.globalCantDir,
  });
}

// ---------------------------------------------------------------------------
// Base task fixture
// ---------------------------------------------------------------------------

const BASE_TASK: Task = {
  id: 'T9101',
  title: 'Composer test task',
  description: 'Task used to exercise composeSpawnPayload.',
  status: 'pending',
  priority: 'medium',
  type: 'task',
  size: 'small',
  acceptance: ['AC1: verify composer shape'],
  createdAt: '2026-04-17T00:00:00Z',
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('composeSpawnPayload — full envelope', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('keeps a worker shell bound as worker when orchestration keywords select an orchestrator persona', async () => {
    const db = env.openDb();
    try {
      await installFixture(
        db,
        env,
        'project-orchestrator.cant',
        FIXTURE_WORKER_CANT.replaceAll('fixture-worker', 'project-orchestrator').replace(
          'role: worker',
          'role: orchestrator',
        ),
      );
      const payload = await composeSpawnPayload(
        db,
        {
          ...BASE_TASK,
          title: 'Fix orchestration worker startup',
          files: ['src/a.ts'],
        },
        {
          tier: 0,
          projectRoot: env.projectRoot,
          workerSession: { sessionId: 'ses_worker', agentId: 'worker-binding' },
          worktreePath: '/worktrees/project/T9101',
        },
      );
      expect(payload.meta.classify.role).toBe('orchestrator');
      expect(payload.prompt).toContain("CLEO_AGENT_ROLE='worker'");
      expect(payload.prompt).not.toContain("CLEO_AGENT_ROLE='orchestrator'");
    } finally {
      db.close();
    }
  });

  it('returns full SpawnPayload shape for tier 0 (worker)', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, pipelineStage: 'implementation', files: ['packages/core/src/foo.ts'] },
        {
          agentId: 'fixture-worker',
          tier: 0,
          role: 'worker',
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          workerSession: { sessionId: 'ses_allocated', agentId: 'allocated-worker' },
          coordinatorSessionId: 'ses_coordinator',
        },
      );
      expect(payload.taskId).toBe('T9101');
      expect(payload.agentId).toBe('fixture-worker');
      expect(payload.role).toBe('worker');
      expect(payload.tier).toBe(0);
      expect(payload.harnessHint).toBe('generic');
      expect(payload.resolvedAgent.agentId).toBe('fixture-worker');
      expect(payload.atomicity.allowed).toBe(true);
      expect(payload.prompt).toContain('T9101');
      expect(payload.meta.composerVersion).toBe('3.0.0');
      expect(payload.meta.protocol).toBeTruthy();
      expect(payload.meta.protocolResolution).toMatchObject({
        protocol: 'implementation',
        source: 'pipelineStage',
      });
      expect(payload.workerSession).toEqual({
        sessionId: 'ses_allocated',
        agentId: 'allocated-worker',
      });
      expect(payload.coordinatorSessionId).toBe('ses_coordinator');
      expect(payload.prompt).toContain(
        "CLEO_SESSION_ID='ses_allocated' CLEO_AGENT_ID='allocated-worker'",
      );
      expect(payload.prompt).toContain('**Protocol authority**: `pipelineStage`');
      expect(payload.meta.promptChars).toBe(payload.prompt.length);
      expect(payload.meta.sourceTier).toBe('global');
    } finally {
      db.close();
    }
  });

  it.each([
    0, 1, 2,
  ] as const)('resolves project worker policy into the tier %i payload', async (tier) => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const workerPolicy = {
        verification: { full: 'ci', local: 'single-file' },
        instructions: ["Use this project's conventions."],
      };
      writeFileSync(
        join(env.projectRoot, '.cleo', 'config.json'),
        JSON.stringify({ orchestrate: { workerPolicy } }),
      );
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        projectRoot: env.projectRoot,
        agentId: 'fixture-worker',
        skipAtomicityCheck: true,
        tier,
        protocol: 'implementation',
      });
      expect(payload.workerPolicy).toEqual(workerPolicy);
      expect(payload.prompt).toContain(
        'Full verification (build, full tests, lint and typecheck): required CI only',
      );
      expect(payload.prompt).not.toContain(
        'cleo verify T9101 --gate qaPassed --evidence "tool:lint;tool:typecheck"',
      );
    } finally {
      db.close();
    }
  });

  it.each([
    { flag: true, explicit: false, expected: true },
    { flag: false, explicit: false, expected: false },
    { flag: false, explicit: true, expected: true },
  ])('auto-tier worker names its lead with leadWorker.v1=$flag and explicit routing=$explicit: $expected', async ({
    flag,
    explicit,
    expected,
  }) => {
    mkdirSync(join(env.projectRoot, '.cleo'), { recursive: true });
    writeFileSync(
      join(env.projectRoot, '.cleo', 'config.json'),
      JSON.stringify({ orchestrate: { leadWorker: { v1: flag } } }),
    );
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['packages/core/src/foo.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          leadMailbox: 'lead-t9000',
          ...(explicit ? { explicitLeadMailbox: true } : {}),
        },
      );
      expect(payload.tier).toBe(0);
      expect(payload.prompt.includes('**Report to your lead:** `mbx_send` to `lead-t9000`')).toBe(
        expected,
      );
      expect(payload.prompt).not.toContain('## Agent Coordination (AgentMBX)');
    } finally {
      db.close();
    }
  });

  it('returns full SpawnPayload shape for tier 1 (lead)', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-lead.cant', FIXTURE_LEAD_CANT);
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        agentId: 'fixture-lead',
        tier: 1,
        role: 'lead',
        harnessHint: 'generic',
        projectRoot: env.projectRoot,
      });
      expect(payload.tier).toBe(1);
      expect(payload.role).toBe('lead');
      expect(payload.atomicity.allowed).toBe(true);
      // A generic harness still needs the owner rule, without worker completion steps.
      expect(payload.prompt).toContain('## CLEO Protocol (embedded — tier 1)');
      expect(payload.prompt).toContain('**Ask the owner.**');
      expect(payload.prompt).not.toMatch(
        /cleo complete|Closing the Task|Quality Gates|Commit atomically/,
      );
    } finally {
      db.close();
    }
  });

  it('returns full SpawnPayload shape for tier 2 (orchestrator)', async () => {
    const db = env.openDb();
    try {
      // Install a minimal orchestrator fixture so orchLevel=0 flows through.
      const FIXTURE_ORCHESTRATOR_CANT = `---
kind: agent
version: 1
---

agent fixture-orchestrator:
  role: orchestrator
  description: "Orchestrator fixture."
  prompt: "You are fixture-orchestrator."
  skills: []
`;
      await installFixture(db, env, 'fixture-orchestrator.cant', FIXTURE_ORCHESTRATOR_CANT);
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        agentId: 'fixture-orchestrator',
        tier: 2,
        role: 'orchestrator',
        harnessHint: 'generic',
        projectRoot: env.projectRoot,
      });
      expect(payload.tier).toBe(2);
      expect(payload.role).toBe('orchestrator');
      expect(payload.atomicity.allowed).toBe(true);
      // Tier 2 + generic harness → skill excerpts AND anti-patterns present.
      expect(payload.prompt).toContain('## Skill Excerpts (tier 2)');
      expect(payload.prompt).toContain('## Anti-Patterns');
    } finally {
      db.close();
    }
  });
});

describe('composeSpawnPayload — harness dedup accounting', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('harnessHint="claude-code" → dedupSavedChars = DEDUP_EMBED_CHARS', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-lead.cant', FIXTURE_LEAD_CANT);
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        agentId: 'fixture-lead',
        tier: 1,
        role: 'lead',
        harnessHint: 'claude-code',
        projectRoot: env.projectRoot,
      });
      expect(payload.harnessHint).toBe('claude-code');
      expect(payload.meta.dedupSavedChars).toBe(DEDUP_EMBED_CHARS);
      // Pointer replaces the embed — no tier-1 embed section in prompt.
      expect(payload.prompt).toContain('## CLEO Protocol (tier 1 — dedup pointer)');
      expect(payload.prompt).not.toContain('## CLEO Protocol (embedded — tier 1)');
      // Pointer body references the canonical AGENTS.md location.
      expect(payload.prompt).toContain('AGENTS.md harness');
    } finally {
      db.close();
    }
  });

  it('harnessHint="generic" → dedupSavedChars = 0', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-lead.cant', FIXTURE_LEAD_CANT);
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        agentId: 'fixture-lead',
        tier: 1,
        role: 'lead',
        harnessHint: 'generic',
        projectRoot: env.projectRoot,
      });
      expect(payload.harnessHint).toBe('generic');
      expect(payload.meta.dedupSavedChars).toBe(0);
      expect(payload.prompt).toContain('## CLEO Protocol (embedded — tier 1)');
    } finally {
      db.close();
    }
  });
});

describe('composeSpawnPayload — atomicity gate', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('role=worker + no AC.files → atomicity.allowed = false (E_ATOMICITY_NO_SCOPE)', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: undefined },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
        },
      );
      expect(payload.atomicity.allowed).toBe(false);
      expect(payload.atomicity.code).toBe('E_ATOMICITY_NO_SCOPE');
    } finally {
      db.close();
    }
  });

  it('role=worker + 3 AC.files → atomicity.allowed = true', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['a.ts', 'b.ts', 'c.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
        },
      );
      expect(payload.atomicity.allowed).toBe(true);
      expect(payload.atomicity.meta?.fileCount).toBe(3);
    } finally {
      db.close();
    }
  });

  it('skipAtomicityCheck=true bypasses the gate even for worker role without files', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: undefined },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          skipAtomicityCheck: true,
        },
      );
      expect(payload.atomicity.allowed).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('composeSpawnPayload — real-registry integration', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('installs agent via W2-3, composes payload, resolvedAgent populated from registry', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-lead.cant', FIXTURE_LEAD_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-lead',
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
        },
      );
      // Agent metadata comes directly from the registry (no mocks).
      expect(payload.resolvedAgent.agentId).toBe('fixture-lead');
      expect(payload.resolvedAgent.tier).toBe('global');
      expect(payload.resolvedAgent.cantSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(payload.resolvedAgent.skills).toEqual(expect.arrayContaining(['ct-cleo']));
      // Role derived from orch_level in the registry.
      expect(payload.role).toBe('lead');
      expect(payload.tier).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('composeSpawnPayload — thin-agent runtime enforcer (T931)', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('throws ThinAgentViolationError when worker payload declares Agent tool', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      await expect(
        composeSpawnPayload(
          db,
          { ...BASE_TASK, files: ['src/a.ts'] },
          {
            agentId: 'fixture-worker',
            role: 'worker',
            tier: 0,
            harnessHint: 'generic',
            projectRoot: env.projectRoot,
            tools: ['Agent', 'Read'],
          },
        ),
      ).rejects.toBeInstanceOf(ThinAgentViolationError);
    } finally {
      db.close();
    }
  });

  it('throws ThinAgentViolationError when worker payload declares Task tool', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      await expect(
        composeSpawnPayload(
          db,
          { ...BASE_TASK, files: ['src/a.ts'] },
          {
            agentId: 'fixture-worker',
            role: 'worker',
            tier: 0,
            harnessHint: 'generic',
            projectRoot: env.projectRoot,
            tools: ['Task'],
          },
        ),
      ).rejects.toBeInstanceOf(ThinAgentViolationError);
    } finally {
      db.close();
    }
  });

  it('allows worker with only safe tools and surfaces mode in meta', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          tools: ['Read', 'Edit'],
        },
      );
      expect(payload.meta.thinAgent?.mode).toBe('strict');
      expect(payload.meta.thinAgent?.stripped).toEqual([]);
      expect(payload.meta.thinAgent?.bypassed).toBe(false);
    } finally {
      db.close();
    }
  });

  it('strip mode: worker with Agent/Task yields stripped tools and metadata', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          tools: ['Agent', 'Read'],
          thinAgentEnforcement: 'strip',
        },
      );
      expect(payload.meta.thinAgent?.mode).toBe('strip');
      expect(payload.meta.thinAgent?.stripped).toEqual(['Agent']);
      expect(payload.meta.thinAgent?.bypassed).toBe(false);
    } finally {
      db.close();
    }
  });

  it('off mode: worker with Agent succeeds with bypassed flag set', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          tools: ['Agent', 'Task', 'Read'],
          thinAgentEnforcement: 'off',
        },
      );
      expect(payload.meta.thinAgent?.mode).toBe('off');
      expect(payload.meta.thinAgent?.bypassed).toBe(true);
    } finally {
      db.close();
    }
  });

  it('lead with Agent tool passes unchanged — leads are permitted to spawn', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-lead.cant', FIXTURE_LEAD_CANT);
      const payload = await composeSpawnPayload(db, BASE_TASK, {
        agentId: 'fixture-lead',
        role: 'lead',
        tier: 1,
        harnessHint: 'generic',
        projectRoot: env.projectRoot,
        tools: ['Agent', 'Task', 'Read'],
      });
      expect(payload.meta.thinAgent?.mode).toBe('strict');
      expect(payload.meta.thinAgent?.stripped).toEqual([]);
      expect(payload.role).toBe('lead');
    } finally {
      db.close();
    }
  });

  it('no-op when tools option omitted — thinAgent meta is undefined', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-worker.cant', FIXTURE_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
        },
      );
      expect(payload.meta.thinAgent).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// T1947 — per-step skill/tool allowlist enforcement (M4 cantbook done-gate)
// ---------------------------------------------------------------------------

// Worker fixture whose resolved skill BASELINE is [ct-cleo, ct-research-agent,
// ct-task-executor] — three skills so the intersection has something to drop.
const FIXTURE_ALLOWLIST_WORKER_CANT = `---
kind: agent
version: 1
---

agent fixture-allowlist-worker:
  role: worker
  parent: cleo-prime
  description: "Allowlist worker fixture."
  prompt: "You are fixture-allowlist-worker."
  skills: ["ct-cleo", "ct-research-agent", "ct-task-executor"]
`;

/**
 * Seed the extra skill-catalog rows the multi-skill fixture binds to. The shared
 * `makeTmpEnv` only seeds `ct-cleo`; the `agent_registry_skills` FK requires a
 * catalog row per bound skill before {@link installAgentFromCant} writes the
 * junction. Idempotent (`INSERT OR IGNORE`).
 */
function seedAllowlistSkills(dbPath: string): void {
  const seedDb = new DatabaseSync(dbPath);
  seedDb.exec('PRAGMA foreign_keys = ON');
  const nowIso = new Date().toISOString();
  const stmt = seedDb.prepare(
    `INSERT OR IGNORE INTO agent_registry_skills (id, slug, name, description, category, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  stmt.run(
    'skill-ct-research-agent',
    'ct-research-agent',
    'CT Research',
    'research',
    'core',
    nowIso,
  );
  stmt.run('skill-ct-task-executor', 'ct-task-executor', 'CT Executor', 'execute', 'core', nowIso);
  seedDb.close();
}

describe('composeSpawnPayload — per-step skill/tool allowlist (T1947)', () => {
  let env: TmpEnv;

  beforeEach(async () => {
    vi.resetModules();
    env = await makeTmpEnv(Math.random().toString(36).slice(2));
    seedAllowlistSkills(env.dbPath);
  });

  afterEach(async () => {
    await env.cleanup();
    vi.restoreAllMocks();
  });

  it('AC4: no allowlist → effectiveSkills equals the Tier-0/1/2 baseline unchanged', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
        },
      );
      // Baseline is the agent's resolved skill set — no restriction applied.
      expect([...payload.effectiveSkills].sort()).toEqual([
        'ct-cleo',
        'ct-research-agent',
        'ct-task-executor',
      ]);
      expect([...payload.effectiveSkills].sort()).toEqual([...payload.resolvedAgent.skills].sort());
      // No allowlist declared → no allowlist meta.
      expect(payload.meta.allowlist).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('AC2/AC6: allowed_skills:[ct-cleo] over baseline [ct-cleo, ct-research-agent, ...] → only ct-cleo', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          // Restrict to one of the three baseline skills.
          allowedSkills: ['ct-cleo'],
        },
      );
      expect(payload.effectiveSkills).toEqual(['ct-cleo']);
      expect(payload.meta.allowlist?.removedSkills.sort()).toEqual([
        'ct-research-agent',
        'ct-task-executor',
      ]);
      expect(payload.meta.allowlist?.skillsEmptiedByAllowlist).toBe(false);
    } finally {
      db.close();
    }
  });

  it('AC2/AC4: intersection NOT union — an allowlisted skill absent from the baseline is NOT added', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          // 'ct-cleo' is in the baseline; 'ct-not-in-baseline' is NOT — it must be ignored.
          allowedSkills: ['ct-cleo', 'ct-not-in-baseline'],
        },
      );
      // Only the intersection survives — the foreign allowlist entry is never injected.
      expect(payload.effectiveSkills).toEqual(['ct-cleo']);
      expect(payload.effectiveSkills).not.toContain('ct-not-in-baseline');
    } finally {
      db.close();
    }
  });

  it('AC2: empty intersection → empty skill set + skillsEmptiedByAllowlist warning, spawn still proceeds', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          // No overlap with the baseline at all.
          allowedSkills: ['ct-nonexistent'],
        },
      );
      expect(payload.effectiveSkills).toEqual([]);
      expect(payload.meta.allowlist?.skillsEmptiedByAllowlist).toBe(true);
      // Spawn proceeds — the prompt is still produced.
      expect(payload.prompt).toContain('T9101');
    } finally {
      db.close();
    }
  });

  it('AC3/AC7: allowed_tools restricts the tool baseline by intersection (enforcement, not prose)', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          // Tool baseline = [Read, Edit, Grep]; restrict to [Read, Grep] + a foreign entry.
          tools: ['Read', 'Edit', 'Grep'],
          allowedTools: ['Read', 'Grep', 'Bash'],
        },
      );
      // Edit dropped (not allowlisted); Bash never added (not in baseline).
      expect(payload.effectiveTools).toEqual(['Read', 'Grep']);
      expect(payload.meta.allowlist?.removedTools).toEqual(['Edit']);
      expect(payload.meta.allowlist?.toolsEmptiedByAllowlist).toBe(false);
      // The tier prose (skill excerpts/guidance) is unaffected — enforcement is on
      // the structured effectiveTools list, not the prompt text.
      expect(payload.prompt).toContain('T9101');
    } finally {
      db.close();
    }
  });

  it('AC3: no allowed_tools → effectiveTools equals the post-thin-agent baseline', async () => {
    const db = env.openDb();
    try {
      await installFixture(db, env, 'fixture-allowlist-worker.cant', FIXTURE_ALLOWLIST_WORKER_CANT);
      const payload = await composeSpawnPayload(
        db,
        { ...BASE_TASK, files: ['src/a.ts'] },
        {
          agentId: 'fixture-allowlist-worker',
          role: 'worker',
          tier: 0,
          harnessHint: 'generic',
          projectRoot: env.projectRoot,
          tools: ['Read', 'Edit'],
        },
      );
      expect(payload.effectiveTools).toEqual(['Read', 'Edit']);
      // Only a skill-side allowlist? none here — but tools baseline present means
      // the allowlist meta stays undefined when NEITHER list is declared.
      expect(payload.meta.allowlist).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
