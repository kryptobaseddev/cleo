/**
 * Snapshot test for the OPERATIONS registry data.
 *
 * Pins the exact JSON shape of the full OPERATIONS array so that any
 * accidental addition, removal, or mutation of an entry is caught
 * immediately. This test MUST pass before and after the T10061 data
 * relocation — it is the primary guard against behavior change.
 *
 * To update the snapshot intentionally:
 *   pnpm vitest --filter @cleocode/contracts run -u
 *
 * @since T10061 — T9833b / E-CLI-BOUNDARY / SG-ARCH-SOLID T9831
 */

import { describe, expect, it } from 'vitest';
import { defineDomain, defineOp, OPERATIONS } from '../dispatch/operations-registry.js';

describe('operations-registry', () => {
  it('registers every gateway/domain/operation exactly once, including tasks.tree', () => {
    const keys = OPERATIONS.map((op) => `${op.gateway}.${op.domain}.${op.operation}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((key) => key === 'query.tasks.tree')).toHaveLength(1);
  });
  it('OPERATIONS snapshot — zero behavior change across relocation', () => {
    expect(JSON.stringify(OPERATIONS)).toMatchSnapshot();
  });

  it('declares deletion force and cascade as distinct optional boolean controls', () => {
    const deletion = OPERATIONS.find(
      (operation) => operation.domain === 'tasks' && operation.operation === 'delete',
    );
    expect(deletion?.requiredParams).toEqual(['taskId']);
    expect(deletion?.params).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'force', type: 'boolean', required: false }),
        expect.objectContaining({ name: 'cascade', type: 'boolean', required: false }),
      ]),
    );
  });

  it('OPERATIONS count is consistent', () => {
    expect(OPERATIONS.length).toBeGreaterThan(0);
    const queryCount = OPERATIONS.filter((o) => o.gateway === 'query').length;
    const mutateCount = OPERATIONS.filter((o) => o.gateway === 'mutate').length;
    expect(queryCount + mutateCount).toBe(OPERATIONS.length);
  });

  it('every operation has required structural fields', () => {
    for (const op of OPERATIONS) {
      expect(typeof op.gateway).toBe('string');
      expect(typeof op.domain).toBe('string');
      expect(typeof op.operation).toBe('string');
      expect(typeof op.description).toBe('string');
      expect(typeof op.tier).toBe('number');
      expect(typeof op.idempotent).toBe('boolean');
      expect(typeof op.sessionRequired).toBe('boolean');
      expect(Array.isArray(op.requiredParams)).toBe(true);
    }
  });

  it('registers docs.status as a read-only, session-independent query', () => {
    const matches = OPERATIONS.filter(
      (operation) => operation.domain === 'docs' && operation.operation === 'status',
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      gateway: 'query',
      idempotent: true,
      sessionRequired: false,
      requiredParams: [],
    });
  });

  it('defineOp is an identity function', () => {
    const def = OPERATIONS[0];
    expect(defineOp(def)).toBe(def);
  });

  it('defineDomain returns the ops array unchanged', () => {
    const ops = OPERATIONS.filter((o) => o.domain === 'tasks');
    const result = defineDomain('tasks', ops);
    expect(result).toBe(ops);
  });

  it('registers tasks.relates.add-batch as a mutate op (T11575)', () => {
    // Regression guard for T11575: the handler + CLI command shipped but the
    // OperationDef was missing, so the dispatcher rejected every call with
    // E_INVALID_OPERATION before it reached the handler.
    const op = OPERATIONS.find((o) => o.domain === 'tasks' && o.operation === 'relates.add-batch');
    expect(op).toBeDefined();
    expect(op?.gateway).toBe('mutate');
    // The CLI accepts either { relations:[...] } or { edges:[...] }, so neither
    // is individually required at the dispatch boundary.
    expect(op?.requiredParams).toEqual([]);
    const paramNames = (op?.params ?? []).map((p) => p.name);
    expect(paramNames).toEqual(expect.arrayContaining(['relations', 'edges', 'dryRun']));
  });
});
