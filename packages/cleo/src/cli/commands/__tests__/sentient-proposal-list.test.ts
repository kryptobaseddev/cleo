/** T15311: run the complete command tree, including Citty's parent callbacks. */
import { runCommand } from 'citty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sentientCommand } from '../sentient.js';

const { list, state } = vi.hoisted(() => ({ list: vi.fn(), state: vi.fn() }));
vi.mock('@cleocode/core/sentient/ops.js', () => ({ sentientProposeList: list }));
vi.mock('@cleocode/core/sentient/state.js', async (load) => ({
  ...(await load<typeof import('@cleocode/core/sentient/state.js')>()),
  readSentientState: state,
}));
// The folders here are names only; worker-runner.test.ts proves how a project is found.
vi.mock('@cleocode/core/sentient/project-root.js', () => ({
  resolveSentientRoot: (folder = process.cwd()) => folder,
}));
// The old SDK object has no dispatch method. Never initialize a real project in this unit test.
vi.mock('@cleocode/core/sdk', () => ({ Cleo: { init: async () => ({}) } }));

const writes: string[] = [];
beforeEach(() => {
  writes.length = 0;
  vi.clearAllMocks();
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('stop after failure');
  });
  state.mockResolvedValue({
    tier2Enabled: false,
    tier2Stats: { proposalsGenerated: 0, proposalsAccepted: 0, proposalsRejected: 0 },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each(
  [[], [{ id: 'T314', title: 'Review a proposed change' }]].map((proposals) => ({ proposals })),
)('returns only the queue for the requested project and limit ($proposals)', async ({
  proposals,
}) => {
  const data = { proposals, total: proposals.length };
  list.mockResolvedValueOnce(data);
  await runCommand(sentientCommand, {
    rawArgs: ['propose', 'list', '--project', 'fixture-root', '--limit', '1'],
  });
  expect(list).toHaveBeenCalledWith('fixture-root', { limit: 1 });
  expect(JSON.parse(writes.join(''))).toMatchObject({
    success: true,
    data,
    meta: { operation: 'sentient.propose.list' },
  });
  expect(state).not.toHaveBeenCalled();
});

it('reports a failed read once without turning it into an empty queue', async () => {
  list.mockRejectedValueOnce(new Error('unavailable'));
  await expect(runCommand(sentientCommand, { rawArgs: ['propose', 'list'] })).rejects.toThrow(
    'stop after failure',
  );
  expect(list).toHaveBeenCalledWith(process.cwd(), { limit: 50 });
  expect(JSON.parse(writes.join(''))).toMatchObject({
    success: false,
    error: { codeName: 'E_SENTIENT_PROPOSE_LIST', message: 'unavailable' },
  });
  expect(state).not.toHaveBeenCalled();
});

it('retains the bare proposal summary', async () => {
  await runCommand(sentientCommand, { rawArgs: ['propose'] });
  expect(JSON.parse(writes.join(''))).toMatchObject({
    success: true,
    data: { tier2Enabled: false },
  });
  expect(state).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();
});
