/**
 * `cleo office list` / `cleo office show` (T15167): list reports every known
 * scope, with `unassigned` where no office exists, and passes its filters.
 *
 * @task T15167
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { officeCommand } from '../office.js';

const { mockCliOutput, mockKnown, mockOpen, mockProjectId } = vi.hoisted(() => ({
  mockCliOutput: vi.fn(),
  mockKnown: vi.fn(),
  mockOpen: vi.fn(),
  mockProjectId: vi.fn(),
}));

vi.mock('@cleocode/core/agents/office.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@cleocode/core/agents/office.js')>();
  return {
    ...real,
    listKnownOfficeScopes: mockKnown,
    openOfficeStore: mockOpen,
    currentOfficeProjectId: mockProjectId,
  };
});

vi.mock('@cleocode/core/store/file-utils', () => ({ resolveProjectRoot: () => '/proj' }));

vi.mock('../../renderers/index.js', () => ({
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
  cliError: vi.fn(),
}));

/** An office store with no office rows: every select returns nothing. */
const emptyStore = {
  select: () => ({
    from: () => ({
      where: () => ({
        all: () => [],
        get: () => undefined,
        orderBy: () => ({ limit: () => ({ all: () => [] }) }),
      }),
    }),
  }),
};

type RunFn = (ctx: { args: Record<string, unknown>; rawArgs: string[] }) => Promise<void>;

function sub(name: string): RunFn {
  const run = (officeCommand.subCommands as Record<string, { run?: RunFn }>)[name]?.run;
  if (!run) throw new Error(`office ${name} has no run`);
  return run;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockProjectId.mockResolvedValue('p1');
  mockOpen.mockResolvedValue(emptyStore);
  mockKnown.mockResolvedValue({
    scopes: [
      { kind: 'orchestrator', projectId: '', ref: '' },
      { kind: 'project', projectId: 'p1', ref: '' },
      { kind: 'epic', projectId: 'p1', ref: 'T15150' },
    ],
    gaps: [],
  });
});

describe('cleo office list', () => {
  it('lists every known scope as unassigned when no office exists', async () => {
    await sub('list')({ args: {}, rawArgs: [] });
    expect(mockKnown).toHaveBeenCalledWith('/proj', 'p1');
    const [data, meta] = mockCliOutput.mock.calls[0] ?? [];
    expect(meta).toMatchObject({ operation: 'office.list' });
    expect(data).toMatchObject({ total: 3, unassigned: 3, gaps: [] });
    expect(
      (data as { offices: Array<{ id: string; state: string }> }).offices.map((o) => [
        o.id,
        o.state,
      ]),
    ).toEqual([
      ['epic:p1:T15150', 'unassigned'],
      ['orchestrator::', 'unassigned'],
      ['project:p1:', 'unassigned'],
    ]);
  });

  it('applies --kind and rejects an unknown kind', async () => {
    await sub('list')({ args: { kind: 'epic' }, rawArgs: [] });
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({ total: 1 });
    await expect(sub('list')({ args: { kind: 'kanban' }, rawArgs: [] })).rejects.toThrow(
      /Unknown office scope kind/,
    );
  });
});

describe('cleo office show', () => {
  it('resolves a scope in the current project and reports it unassigned', async () => {
    await sub('show')({ args: { scope: 'epic:T15150' }, rawArgs: [] });
    expect(mockCliOutput.mock.calls[0]?.[0]).toMatchObject({
      office: { id: 'epic:p1:T15150', state: 'unassigned', exists: false },
      events: [],
    });
  });
});
