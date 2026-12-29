/** @task T15992 */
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
      'check.review.packet',
      'check.review.check',
      'check.review.verdict',
    ],
    CLEO_RPC_SESSION_BOUND_OPERATIONS: ['tasks.claim', 'check.review.verdict'],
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
    CLEO_RPC_REMOTE_OPERATIONS: host.CLEO_RPC_REMOTE_OPERATIONS.filter(
      (key) => key !== 'check.review.verdict',
    ),
    CLEO_RPC_MUTATE_OPERATIONS: ['tasks.delete', 'tasks.claim'],
    CLEO_RPC_SESSION_BOUND_OPERATIONS: ['tasks.claim'],
    CLEO_RPC_APPROVAL_OPERATIONS: ['tasks.delete'],
  };
  const read = ['nexus_whoami', 'cleo_tasks_find', 'cleo_tasks_claim_show', 'cleo_admin_tool_tree'];
  const context = host
    .exposedOperations()
    .filter(
      (op) => op.gateway === 'query' && ['check', 'docs', 'session', 'memory'].includes(op.domain),
    )
    .map((op) => ({ name: host.operationToToolName(op) }));
  const listings = {
    read,
    context,
    full: [...read, ...context, 'cleo_tasks_claim', 'cleo_tasks_delete'],
  };
  return { host, wire, listings, check: () => compareNexusCatalogs(host, wire, listings) };
}

describe('Nexus catalog audit', () => {
  it('separates ordinary reads from consented context and keeps the verdict host-only', () => {
    expect(fixture().check()).toMatchObject({
      host: 27,
      nexus: 26,
      read: 3,
      context: 21,
      full: 26,
      writes: 2,
      gaps: [{ tool: 'cleo_check_review_verdict', missing: 'Nexus allowlist' }],
    });
  });
  it.each([
    ['stale gap', ({ host }) => host.CLEO_RPC_REMOTE_OPERATIONS.pop()],
    ['unclassified omission', ({ host }) => host.CLEO_RPC_REMOTE_OPERATIONS.push('tasks.new')],
    ['reviewer route', ({ wire }) => wire.CLEO_RPC_REMOTE_OPERATIONS.push('check.review.verdict')],
    ['reviewer listing', ({ listings }) => listings.full.push('cleo_check_review_verdict')],
    [
      'missing context listing',
      ({ listings }) => {
        delete listings.context;
      },
    ],
    ['context omits a read', ({ listings }) => listings.context.pop()],
    ['duplicate context entry', ({ listings }) => listings.context.push('cleo_memory_find')],
    ['ordinary read exposes memory', ({ listings }) => listings.read.push('cleo_memory_find')],
    ['context exposes ordinary read', ({ listings }) => listings.context.push('cleo_tasks_find')],
    ['context permits writes', ({ listings }) => listings.context.push('cleo_tasks_claim')],
    [
      'new context read advertised as ordinary',
      ({ host, wire, listings }) => {
        host.CLEO_RPC_REMOTE_OPERATIONS.push('memory.new');
        wire.CLEO_RPC_REMOTE_OPERATIONS.push('memory.new');
        listings.read.push('cleo_memory_new');
        listings.full.push('cleo_memory_new');
      },
    ],
    [
      'missing tree route',
      ({ wire }) => {
        wire.CLEO_RPC_REMOTE_OPERATIONS = wire.CLEO_RPC_REMOTE_OPERATIONS.filter(
          (k) => k !== 'admin.tool-tree',
        );
      },
    ],
    [
      'missing claim discovery',
      ({ listings }) => {
        listings.full = listings.full.filter((tool) => tool !== 'cleo_tasks_claim_show');
      },
    ],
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
    ['unbound reviewer', ({ host }) => host.CLEO_RPC_SESSION_BOUND_OPERATIONS.pop()],
  ])('rejects %s', (_, change) => {
    const data = fixture();
    change(data);
    expect(data.check).toThrow();
  });
});
