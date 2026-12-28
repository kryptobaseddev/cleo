/**
 * session start --note, default --scope and default --name (T14864).
 *
 * AC1 note recorded; AC2 scope defaults to global and name to the agent handle; AC3 explicit values win.
 */

import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockLoadSessions = vi.fn<() => Promise<Session[]>>();
const mockUpsertSingleSession = vi.fn<(session: Session) => Promise<void>>();
const mockRemoveSingleSession = vi.fn<(id: string) => Promise<void>>();
const mockGetActiveSession = vi.fn<() => Promise<Session | null>>();
const mockGetMetaValue = vi.fn();
const mockSetMetaValue = vi.fn().mockResolvedValue(undefined);
const mockLoadSingleTask = vi.fn();

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn().mockImplementation(() =>
    Promise.resolve({
      loadSessions: mockLoadSessions,
      upsertSingleSession: mockUpsertSingleSession,
      removeSingleSession: mockRemoveSingleSession,
      getActiveSession: mockGetActiveSession,
      resolveCurrentSession: mockGetActiveSession,
      getMetaValue: mockGetMetaValue,
      setMetaValue: mockSetMetaValue,
      transaction: (start: () => Promise<unknown>) => start(),
      loadSingleTask: mockLoadSingleTask,
    }),
  ),
}));

// T12530: the accessor is mocked, so there is no binding store to read; treat
// the caller as unidentified (the single-session guard these tests pin).
vi.mock('../../store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store/session-store.js')>();
  return {
    ...actual,
    bindStartedSession: vi.fn(async () => []),
    findSessionStartConflicts: vi.fn(async (candidates: readonly Session[]) => ({
      held: null,
      identified: false,
      blocking: candidates,
    })),
  };
});

// Stub out all side-effect imports that aren't under test
vi.mock('../../hooks/registry.js', () => ({
  hooks: {
    dispatch: vi.fn().mockResolvedValue(undefined),
    register: vi.fn(),
  },
}));
vi.mock('../../hooks/handlers/index.js', () => ({}));
vi.mock('../session-journal.js', () => ({
  appendSessionJournalEntry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../metrics/provider-detection.js', () => ({
  detectRuntimeProviderContext: vi.fn().mockReturnValue({ runtimeProviderId: null }),
}));
vi.mock('../../memory/memory-bridge.js', () => ({
  refreshMemoryBridge: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../agent-session-adapter.js', () => ({
  openAgentSession: vi.fn().mockResolvedValue(null),
  closeAgentSession: vi.fn().mockResolvedValue(undefined),
  wrapWithAgentSession: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal Session fixture.
 */
function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    name: `session-${id}`,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('sessionStart --note, default scope and default name (T14864)', () => {
  const PROJECT_ROOT = '/tmp/test-project';
  const saved = process.env['CLEO_AGENT_ID'];

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['CLEO_AGENT_ID'];
    mockGetMetaValue.mockResolvedValue(null);
    mockSetMetaValue.mockResolvedValue(undefined);
    mockUpsertSingleSession.mockResolvedValue(undefined);
    mockLoadSingleTask.mockResolvedValue({ id: 'T001', title: 'test' });
    mockGetActiveSession.mockResolvedValue(null);
    mockLoadSessions.mockResolvedValue([]);
  });

  afterEach(() => {
    if (saved === undefined) delete process.env['CLEO_AGENT_ID'];
    else process.env['CLEO_AGENT_ID'] = saved;
  });

  async function start(params: Record<string, unknown>): Promise<Session> {
    const { sessionStart } = await import('../../session/engine-ops.js');
    const result = await sessionStart(PROJECT_ROOT, params as { scope?: string });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    const stored = mockUpsertSingleSession.mock.calls
      .map((c) => c[0])
      .find((s) => s.id === (result.data as Session).id);
    expect(stored).toBeDefined();
    return stored as Session;
  }

  it('AC1: --note is recorded on the session', async () => {
    const s = await start({
      scope: 'global',
      name: 'n',
      note: '  picking up the rate-limit bug  ',
    });
    expect(s.notes).toEqual(['picking up the rate-limit bug']);
  });

  it('AC1: no note leaves the notes list unset', async () => {
    const s = await start({ scope: 'global', name: 'n' });
    expect(s.notes).toBeUndefined();
    const blank = await start({ scope: 'global', name: 'n', note: '   ' });
    expect(blank.notes).toBeUndefined();
  });

  it('AC2: scope defaults to global when omitted', async () => {
    const s = await start({ name: 'n' });
    expect(s.scope).toEqual({ type: 'global' });
    expect(s.scopeKind).toBe('global');
  });

  it('AC2: name defaults from the agent handle when omitted', async () => {
    const s = await start({ agentHandle: 'worker-T14864' });
    expect(s.name).toBe('worker-T14864');
    expect(s.agentHandle).toBe('worker-T14864');
  });

  it('AC2: name falls back to CLEO_AGENT_ID, then to the generated session id', async () => {
    process.env['CLEO_AGENT_ID'] = 'env-agent';
    expect((await start({})).name).toBe('env-agent');
    delete process.env['CLEO_AGENT_ID'];
    const s = await start({});
    expect(s.name).toBe('session-' + s.id);
  });

  it('AC3: explicit scope and name win over the defaults', async () => {
    process.env['CLEO_AGENT_ID'] = 'env-agent';
    const s = await start({ scope: 'epic:T001', name: 'explicit-name', agentHandle: 'handle' });
    expect(s.name).toBe('explicit-name');
    expect(s.scope).toMatchObject({ type: 'epic', rootTaskId: 'T001' });
  });
});
