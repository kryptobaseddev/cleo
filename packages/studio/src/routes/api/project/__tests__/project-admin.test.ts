/**
 * Unit tests for the project admin API endpoints:
 *
 *   DELETE /api/project/[id]          — selected-project-only unregister with confirmation + reversible receipt (T15340)
 *   POST   /api/project/[id]/index    — cleo nexus analyze <path> --json
 *   POST   /api/project/[id]/reindex  — cleo nexus analyze <path> --json (same)
 *   POST   /api/project/clean         — dry-run default, exact-row confirmation, moved-project refusal (T15340)
 *   POST   /api/project/scan          — cleo nexus projects scan --json [flags]
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock spawn-cli module
// ---------------------------------------------------------------------------

vi.mock('$lib/server/spawn-cli.js', () => ({
  runCleoCli: vi.fn(),
}));

import { runCleoCli as mockRunCleoCli } from '$lib/server/spawn-cli.js';

const runCleoCli = mockRunCleoCli as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Mock project-context module
// ---------------------------------------------------------------------------

vi.mock('$lib/server/project-context.js', () => ({
  listRegisteredProjects: vi.fn(),
  resolveProjectContext: vi.fn(),
  clearActiveProjectId: vi.fn(),
}));

import {
  clearActiveProjectId as mockClearActiveProjectId,
  listRegisteredProjects as mockListProjects,
  resolveProjectContext as mockResolveProjectContext,
} from '$lib/server/project-context.js';

const listRegisteredProjects = mockListProjects as ReturnType<typeof vi.fn>;
const resolveProjectContext = mockResolveProjectContext as ReturnType<typeof vi.fn>;
const clearActiveProjectId = mockClearActiveProjectId as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Mock core cleanProjects + unregisterProjectWithReceipt for unit tests
// ---------------------------------------------------------------------------

vi.mock('@cleocode/core/nexus/projects-clean.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/core/nexus/projects-clean.js')>();
  return {
    ...actual,
    cleanProjects: vi.fn(),
  };
});

vi.mock('@cleocode/core/nexus/unregister-receipt.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@cleocode/core/nexus/unregister-receipt.js')>();
  return {
    ...actual,
    unregisterProjectWithReceipt: vi.fn(),
  };
});

import {
  cleanProjects as mockCleanProjects,
  NoCriteriaError,
} from '@cleocode/core/nexus/projects-clean.js';
import {
  unregisterProjectWithReceipt as mockUnregisterWithReceipt,
  UnregisterReceiptError,
} from '@cleocode/core/nexus/unregister-receipt.js';

const cleanProjects = mockCleanProjects as ReturnType<typeof vi.fn>;
const unregisterProjectWithReceipt = mockUnregisterWithReceipt as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

/** Successful LAFS envelope. */
function okEnvelope(data: Record<string, unknown> = {}): {
  ok: boolean;
  envelope: Record<string, unknown>;
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  return {
    ok: true,
    envelope: { success: true, data },
    stdout: JSON.stringify({ success: true, data }),
    stderr: '',
    exitCode: 0,
  };
}

/** Failed CLI result (non-zero exit). */
function failResult(stderr = 'CLI error'): {
  ok: boolean;
  envelope: null;
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  return { ok: false, envelope: null, stdout: '', stderr, exitCode: 1 };
}

/** Minimal registered project fixture. */
const TEST_PROJECT = {
  projectId: 'proj-abc123',
  name: 'my-project',
  projectPath: '/home/user/code/my-project',
  brainDbPath: null,
  tasksDbPath: null,
  lastIndexed: null,
  taskCount: 0,
  nodeCount: 0,
  relationCount: 0,
  fileCount: 0,
  lastSeen: '2026-04-15T00:00:00.000Z',
  healthStatus: 'healthy',
};

const TEST_LOCALS = {
  projectCtx: {
    projectId: TEST_PROJECT.projectId,
    name: TEST_PROJECT.name,
    projectPath: TEST_PROJECT.projectPath,
    brainDbPath: '/home/user/code/my-project/.cleo/cleo.db',
    tasksDbPath: '/home/user/code/my-project/.cleo/cleo.db',
    brainDbExists: true,
    tasksDbExists: true,
  },
};

const FAKE_COOKIES = {
  get: vi.fn(),
  set: vi.fn(),
  delete: vi.fn(),
};

function makeCleanResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dryRun: true,
    matched: 1,
    purged: 0,
    remaining: 2,
    totalCount: 2,
    sample: ['/tmp/scratch-proj'],
    candidates: [
      {
        projectId: 'proj-temp',
        projectPath: '/tmp/scratch-proj',
        reasons: ['temp-path'],
      },
    ],
    classification: {
      total: 2,
      missingPath: 0,
      tempPath: 1,
      testPath: 0,
      stale: 1,
      retained: 1,
      aliases: 0,
      orphanAliases: 0,
    },
    matchedByReason: { 'temp-path': 1 },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Handler import helpers — dynamic import after mocks are registered
// ---------------------------------------------------------------------------

async function importDelete(): Promise<{
  DELETE: (ctx: {
    params: { id: string };
    request: Request;
    locals: typeof TEST_LOCALS;
    cookies: typeof FAKE_COOKIES;
  }) => Promise<Response>;
}> {
  return import('../[id]/+server.js') as Promise<{
    DELETE: (ctx: {
      params: { id: string };
      request: Request;
      locals: typeof TEST_LOCALS;
      cookies: typeof FAKE_COOKIES;
    }) => Promise<Response>;
  }>;
}

async function importIndex(): Promise<{
  POST: (ctx: { params: { id: string } }) => Promise<Response>;
}> {
  return import('../[id]/index/+server.js') as Promise<{
    POST: (ctx: { params: { id: string } }) => Promise<Response>;
  }>;
}

async function importReindex(): Promise<{
  POST: (ctx: { params: { id: string } }) => Promise<Response>;
}> {
  return import('../[id]/reindex/+server.js') as Promise<{
    POST: (ctx: { params: { id: string } }) => Promise<Response>;
  }>;
}

async function importClean(): Promise<{
  POST: (ctx: { request: Request; locals: typeof TEST_LOCALS }) => Promise<Response>;
}> {
  return import('../clean/+server.js') as Promise<{
    POST: (ctx: { request: Request; locals: typeof TEST_LOCALS }) => Promise<Response>;
  }>;
}

async function importScan(): Promise<{
  POST: (ctx: { request: Request }) => Promise<Response>;
}> {
  return import('../scan/+server.js') as Promise<{
    POST: (ctx: { request: Request }) => Promise<Response>;
  }>;
}

function makeRequest(body: unknown = null, method = 'POST'): Request {
  if (body === null) {
    return new Request('http://localhost/', { method });
  }
  return new Request('http://localhost/', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  listRegisteredProjects.mockReturnValue([TEST_PROJECT]);
  resolveProjectContext.mockReturnValue(TEST_LOCALS.projectCtx);
});

afterEach(() => {
  vi.clearAllMocks();
});

// ===========================================================================
// DELETE /api/project/[id]
// ===========================================================================

describe('DELETE /api/project/[id]', () => {
  it('unregisters only the selected project when confirmed by name and returns a receipt', async () => {
    const receipt = {
      receiptId: 'rcpt-123',
      action: 'project.unregister',
      projectId: 'proj-abc123',
      name: 'my-project',
      projectPath: '/home/user/code/my-project',
      removedAt: '2026-12-20T00:00:00.000Z',
      storePath: '/tmp/cleo/cleo.db',
      receiptPath: '/tmp/cleo/audit/unregister-receipt-rcpt-123.json',
      restoreCommand: 'cleo nexus register "/home/user/code/my-project"',
      snapshot: {
        registry: { projectId: 'proj-abc123' },
        locations: [],
        gitState: [],
        paths: [],
        aliases: [],
      },
    };
    unregisterProjectWithReceipt.mockResolvedValue(receipt);
    const { DELETE } = await importDelete();

    const res = await DELETE({
      params: { id: 'proj-abc123' },
      request: makeRequest({ confirm: 'my-project' }, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(res.status).toBe(200);
    expect(unregisterProjectWithReceipt).toHaveBeenCalledWith('proj-abc123', {
      actor: 'studio-admin',
    });
    expect(clearActiveProjectId).toHaveBeenCalledWith(FAKE_COOKIES);

    const body = (await res.json()) as {
      success: boolean;
      data: { removed: boolean; receipt: { receiptId: string } };
    };
    expect(body.success).toBe(true);
    expect(body.data.removed).toBe(true);
    expect(body.data.receipt.receiptId).toBe('rcpt-123');
  });

  it('refuses with 403 E_PROJECT_SCOPE_MISMATCH when targeting a different project', async () => {
    const { DELETE } = await importDelete();

    const res = await DELETE({
      params: { id: 'proj-other-999' },
      request: makeRequest({ confirm: 'other-project' }, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(res.status).toBe(403);
    expect(unregisterProjectWithReceipt).not.toHaveBeenCalled();

    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_PROJECT_SCOPE_MISMATCH');
  });

  it('refuses with 400 E_CONFIRMATION_REQUIRED when confirmation name is missing or wrong', async () => {
    const { DELETE } = await importDelete();

    const missingRes = await DELETE({
      params: { id: 'proj-abc123' },
      request: makeRequest(null, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe(
      'E_CONFIRMATION_REQUIRED',
    );

    const wrongRes = await DELETE({
      params: { id: 'proj-abc123' },
      request: makeRequest({ confirm: 'wrong-name' }, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(wrongRes.status).toBe(400);
    expect(((await wrongRes.json()) as { error: { code: string } }).error.code).toBe(
      'E_CONFIRMATION_REQUIRED',
    );
    expect(unregisterProjectWithReceipt).not.toHaveBeenCalled();
  });

  it('returns 404 when the selected project is absent from the registry', async () => {
    unregisterProjectWithReceipt.mockRejectedValue(
      new UnregisterReceiptError('E_PROJECT_NOT_FOUND', 'no such project'),
    );
    const { DELETE } = await importDelete();

    const res = await DELETE({
      params: { id: 'proj-abc123' },
      request: makeRequest({ confirm: 'my-project' }, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_PROJECT_NOT_FOUND');
  });

  it('returns 400 for empty project id', async () => {
    const { DELETE } = await importDelete();

    const res = await DELETE({
      params: { id: '' },
      request: makeRequest({ confirm: 'my-project' }, 'DELETE'),
      locals: TEST_LOCALS,
      cookies: FAKE_COOKIES,
    });
    expect(res.status).toBe(400);
  });
});

// ===========================================================================
// POST /api/project/[id]/index
// ===========================================================================

describe('POST /api/project/[id]/index', () => {
  it('calls cleo nexus analyze <projectPath> --json', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importIndex();

    await POST({ params: { id: 'proj-abc123' } });

    expect(runCleoCli).toHaveBeenCalledWith([
      'nexus',
      'analyze',
      '/home/user/code/my-project',
      '--json',
    ]);
  });

  it('returns 404 when project is not in registry', async () => {
    listRegisteredProjects.mockReturnValue([]);
    const { POST } = await importIndex();

    const res = await POST({ params: { id: 'proj-missing' } });
    expect(res.status).toBe(404);
  });

  it('returns 400 with E_INDEX_FAILED when CLI fails', async () => {
    runCleoCli.mockResolvedValue(failResult('analyze error'));
    const { POST } = await importIndex();

    const res = await POST({ params: { id: 'proj-abc123' } });
    expect(res.status).toBe(400);

    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_INDEX_FAILED');
    expect(body.error.message).toContain('analyze error');
  });

  it('returns success envelope on ok result', async () => {
    runCleoCli.mockResolvedValue(okEnvelope({ filesIndexed: 42 }));
    const { POST } = await importIndex();

    const res = await POST({ params: { id: 'proj-abc123' } });
    const body = (await res.json()) as { success: boolean };
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });
});

// ===========================================================================
// POST /api/project/[id]/reindex
// ===========================================================================

describe('POST /api/project/[id]/reindex', () => {
  it('calls cleo nexus analyze <projectPath> --json (same as index)', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importReindex();

    await POST({ params: { id: 'proj-abc123' } });

    expect(runCleoCli).toHaveBeenCalledWith([
      'nexus',
      'analyze',
      '/home/user/code/my-project',
      '--json',
    ]);
  });

  it('returns 404 when project is not in registry', async () => {
    listRegisteredProjects.mockReturnValue([]);
    const { POST } = await importReindex();

    const res = await POST({ params: { id: 'proj-missing' } });
    expect(res.status).toBe(404);
  });

  it('returns 400 with E_REINDEX_FAILED when CLI fails', async () => {
    runCleoCli.mockResolvedValue(failResult('reindex error'));
    const { POST } = await importReindex();

    const res = await POST({ params: { id: 'proj-abc123' } });
    expect(res.status).toBe(400);

    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_REINDEX_FAILED');
  });
});

// ===========================================================================
// POST /api/project/clean
// ===========================================================================

describe('POST /api/project/clean', () => {
  it('defaults to dry-run with refuseMissingPaths=true when dryRun is omitted', async () => {
    cleanProjects.mockResolvedValue(makeCleanResult());
    const { POST } = await importClean();

    const res = await POST({
      request: makeRequest({ includeTemp: true }),
      locals: TEST_LOCALS,
    });
    expect(res.status).toBe(200);
    expect(cleanProjects).toHaveBeenCalledWith(
      expect.objectContaining({
        dryRun: true,
        includeTemp: true,
        refuseMissingPaths: true,
      }),
    );
  });

  it('refuses live purge without exact-row confirmation (400 E_CONFIRMATION_REQUIRED)', async () => {
    const { POST } = await importClean();

    const res = await POST({
      request: makeRequest({ dryRun: false, includeTemp: true }),
      locals: TEST_LOCALS,
    });
    expect(res.status).toBe(400);
    expect(cleanProjects).not.toHaveBeenCalled();

    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_CONFIRMATION_REQUIRED');
  });

  it('refuses live purge when a confirmed row may have moved (409 E_PROJECT_MAY_HAVE_MOVED)', async () => {
    cleanProjects.mockResolvedValue(
      makeCleanResult({
        matched: 0,
        candidates: [],
        missingPaths: [
          {
            projectId: 'proj-moved',
            projectPath: '/home/user/old-path',
            reasons: ['pattern'],
          },
        ],
      }),
    );
    const { POST } = await importClean();

    const res = await POST({
      request: makeRequest({
        dryRun: false,
        pattern: 'old-path',
        confirm: {
          rows: [{ projectId: 'proj-moved', projectPath: '/home/user/old-path' }],
        },
      }),
      locals: TEST_LOCALS,
    });
    expect(res.status).toBe(409);
    expect(cleanProjects).toHaveBeenCalledTimes(1); // preview only, never live

    const body = (await res.json()) as { success: boolean; error: { code: string } };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_PROJECT_MAY_HAVE_MOVED');
  });

  it('executes scoped live purge only when confirm.rows matches candidates 1:1', async () => {
    cleanProjects.mockResolvedValueOnce(makeCleanResult()).mockResolvedValueOnce(
      makeCleanResult({
        dryRun: false,
        purged: 1,
        remaining: 1,
        receipt: {
          auditId: 'audit-1',
          storePath: '/tmp/cleo.db',
          removed: [
            { projectId: 'proj-temp', projectPath: '/tmp/scratch-proj', reasons: ['temp-path'] },
          ],
          aliasesRemoved: 0,
          orphanAliasesRemoved: 0,
        },
      }),
    );
    const { POST } = await importClean();

    const res = await POST({
      request: makeRequest({
        dryRun: false,
        includeTemp: true,
        confirm: {
          rows: [{ projectId: 'proj-temp', projectPath: '/tmp/scratch-proj' }],
        },
      }),
      locals: TEST_LOCALS,
    });
    expect(res.status).toBe(200);
    expect(cleanProjects).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        dryRun: false,
        refuseMissingPaths: true,
        onlyProjectIds: ['proj-temp'],
      }),
    );
  });

  it('returns 400 with E_NO_CRITERIA when no filter criteria are supplied', async () => {
    cleanProjects.mockRejectedValue(new NoCriteriaError());
    const { POST } = await importClean();

    const res = await POST({ request: makeRequest({}), locals: TEST_LOCALS });
    expect(res.status).toBe(400);

    const body = (await res.json()) as {
      success: boolean;
      error: { code: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_NO_CRITERIA');
  });
});

// ===========================================================================
// POST /api/project/scan
// ===========================================================================

describe('POST /api/project/scan', () => {
  it('constructs base args: nexus projects scan --json', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({}) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    expect(args[0]).toBe('nexus');
    expect(args[1]).toBe('projects');
    expect(args[2]).toBe('scan');
    expect(args[3]).toBe('--json');
  });

  it('passes --roots <value> when roots is provided', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({ roots: '~/code,~/projects' }) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    const rootsIdx = args.indexOf('--roots');
    expect(rootsIdx).toBeGreaterThan(-1);
    expect(args[rootsIdx + 1]).toBe('~/code,~/projects');
  });

  it('passes --max-depth <n> when maxDepth is a positive integer', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({ maxDepth: 4 }) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    const depthIdx = args.indexOf('--max-depth');
    expect(depthIdx).toBeGreaterThan(-1);
    expect(args[depthIdx + 1]).toBe('4');
  });

  it('passes --auto-register when autoRegister is true', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({ autoRegister: true }) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    expect(args).toContain('--auto-register');
  });

  it('does NOT pass --auto-register when omitted', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({}) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    expect(args).not.toContain('--auto-register');
  });

  it('does NOT pass --max-depth when maxDepth is 0 or missing', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest({ maxDepth: 0 }) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    expect(args).not.toContain('--max-depth');
  });

  it('returns 400 with E_SCAN_FAILED when CLI fails', async () => {
    runCleoCli.mockResolvedValue(failResult('scan error'));
    const { POST } = await importScan();

    const res = await POST({ request: makeRequest({}) });
    expect(res.status).toBe(400);

    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('E_SCAN_FAILED');
    expect(body.error.message).toContain('scan error');
  });

  it('returns success envelope on ok result', async () => {
    runCleoCli.mockResolvedValue(okEnvelope({ found: 10, registered: 3 }));
    const { POST } = await importScan();

    const res = await POST({ request: makeRequest({}) });
    const body = (await res.json()) as { success: boolean };
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
  });

  it('handles empty body gracefully (no body = default args only)', async () => {
    runCleoCli.mockResolvedValue(okEnvelope());
    const { POST } = await importScan();

    await POST({ request: makeRequest(null) });

    const args: string[] = runCleoCli.mock.calls[0][0];
    expect(args).toEqual(['nexus', 'projects', 'scan', '--json']);
  });
});
