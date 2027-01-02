/** @task T15328 */
import { describe, expect, it } from 'vitest';
import { compareNexusCatalogs } from '../check-nexus-catalog.mjs';

function fixture() {
  const host = {
    CLEO_RPC_REMOTE_OPERATIONS: [
      'tasks.find',
      'tasks.delete',
      'tasks.claim',
      'tasks.claim.show',
      'admin.tool-tree',
      'memory.find',
      'memory.fetch',
      'memory.recent',
      'memory.lessons',
      'memory.timeline',
      'memory.learning.find',
      'memory.pattern.find',
      'memory.decision.find',
      'docs.status',
      'docs.fetch',
      'docs.find',
      'docs.list',
      'docs.search',
      'session.status',
      'session.briefing.show',
      'session.list',
      'session.show',
      'session.find',
      'session.handoff.show',
      'goal.list',
      'goal.status',
      'goal.progress',
      'goal.draft.show',
      'check.review.packet',
      'check.review.check',
      'check.review.verdict',
    ],
    CLEO_RPC_SESSION_BOUND_OPERATIONS: [
      'tasks.claim',
      'goal.status',
      'goal.progress',
      'goal.draft.show',
      'check.review.verdict',
    ],
    operationToToolName: ({ domain, operation }) =>
      'cleo_' + domain + '_' + operation.replace(/[.-]/g, '_'),
    exposedOperations() {
      return this.CLEO_RPC_REMOTE_OPERATIONS.map((key) => {
        const [domain, ...op] = key.split('.');
        return {
          domain,
          operation: op.join('.'),
          gateway: ['tasks.claim', 'tasks.delete', 'check.review.verdict'].includes(key)
            ? 'mutate'
            : 'query',
          mcpApprovalRequired: key === 'tasks.delete',
        };
      });
    },
  };
  const wire = {
    CLEO_RPC_REMOTE_OPERATIONS: ['tasks.find', 'tasks.delete', 'tasks.claim'],
    CLEO_RPC_MUTATE_OPERATIONS: ['tasks.delete', 'tasks.claim'],
    CLEO_RPC_SESSION_BOUND_OPERATIONS: ['tasks.claim'],
    CLEO_RPC_APPROVAL_OPERATIONS: ['tasks.delete'],
  };
  const read = ['nexus_whoami', 'cleo_tasks_find'];
  const listings = { read, full: [...read, 'cleo_tasks_claim', 'cleo_tasks_delete'] };
  return { host, wire, listings, check: () => compareNexusCatalogs(host, wire, listings) };
}

describe('Nexus catalog audit', () => {
  it('distinguishes a missing source route from a deployment awaiting a release', () => {
    const { wire, listings, check } = fixture();
    const initial = check();
    expect(initial).toMatchObject({ host: 31, nexus: 3, read: 1, full: 3, writes: 2 });
    expect(initial.gaps).toHaveLength(28);
    expect(initial.gaps).toContainEqual({
      tool: 'cleo_goal_list',
      kind: 'project goal read',
      missing: 'Nexus allowlist',
    });
    expect(initial.gaps.filter((g) => g.kind === 'memory read')).toHaveLength(8);
    expect(initial.gaps.every((g) => g.missing === 'Nexus allowlist')).toBe(true);
    wire.CLEO_RPC_REMOTE_OPERATIONS.push('tasks.claim.show');
    expect(check().gaps.filter((g) => g.missing === 'deployment')).toEqual([
      { tool: 'cleo_tasks_claim_show', kind: 'discovery read', missing: 'deployment' },
    ]);
    for (const list of [listings.read, listings.full]) list.push({ name: 'cleo_tasks_claim_show' });
    expect(check().gaps.map((g) => g.tool)).not.toContain('cleo_tasks_claim_show');
  });
  it.each([
    ['stale gap', ({ host }) => host.CLEO_RPC_REMOTE_OPERATIONS.pop()],
    ['unclassified omission', ({ host }) => host.CLEO_RPC_REMOTE_OPERATIONS.push('tasks.new')],
    ['new source route', ({ wire }) => wire.CLEO_RPC_REMOTE_OPERATIONS.push('memory.find')],
    [
      'unadvertised host operation',
      ({ wire }) => wire.CLEO_RPC_REMOTE_OPERATIONS.push('tasks.unknown'),
    ],
    ['unexpected remote board', ({ listings }) => listings.full.push('cleo_session_board')],
    ['duplicate name', ({ listings }) => listings.read.push('cleo_tasks_find')],
    [
      'missing read listing',
      ({ listings }) => {
        delete listings.read;
      },
    ],
    ['read scope permits mutation', ({ listings }) => listings.read.push('cleo_tasks_delete')],
    ['unavailable full tool', ({ listings }) => listings.full.pop()],
    ['write mismatch', ({ wire }) => wire.CLEO_RPC_MUTATE_OPERATIONS.pop()],
    ['missing approval', ({ wire }) => wire.CLEO_RPC_APPROVAL_OPERATIONS.pop()],
    ['missing session binding', ({ wire }) => wire.CLEO_RPC_SESSION_BOUND_OPERATIONS.pop()],
    ['unbound goal read', ({ host }) => host.CLEO_RPC_SESSION_BOUND_OPERATIONS.splice(1, 1)],
    ['unbound reviewer', ({ host }) => host.CLEO_RPC_SESSION_BOUND_OPERATIONS.pop()],
  ])('rejects %s', (_, change) => {
    const data = fixture();
    change(data);
    expect(data.check).toThrow();
  });
});
