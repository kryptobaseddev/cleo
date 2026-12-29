import { ENVELOPE_DATA_BYTE_CAP } from '@cleocode/core/dispatch/mvi-projection';
import { createTestDb } from '@cleocode/core/store/__tests__/test-db-helper';
import { getBrainAccessor } from '@cleocode/core/store/memory-accessor';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { routeUnary } from '@cleocode/runtime/gateway/http';
import { callTool } from '@cleocode/runtime/gateway/mcp';
import { expect, it, vi } from 'vitest';
import { MemoryHandler } from '../memory.js';

it('caps memory.find on both gateways and returns every hit on explicit full reads (T15053)', async () => {
  const env = await createTestDb();
  try {
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    const brain = await getBrainAccessor(env.tempDir);
    const query = 'gatewayrecall';
    const ids = Array.from({ length: 60 }, (_, i) => `O-gateway-${i}`);
    for (const id of ids) {
      await brain.addObservation({
        id,
        type: 'decision',
        title: `${query} ${id} ${'界'.repeat(48)}`,
        narrative: 'Continuity decision',
        sourceType: 'manual',
        verified: true,
      });
    }
    const gateway = createGatewayHandler({ handlers: new Map([['memory', new MemoryHandler()]]) });
    const params = { query, limit: ids.length, tables: ['observations'] };
    const mcp = async (args: Record<string, unknown>) => {
      const result = await callTool(gateway, 'cleo_memory_find', args);
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0]!.text).data;
    };
    const http = async (args: Record<string, unknown>) => {
      const result = await routeUnary(gateway, {
        gateway: 'query',
        domain: 'memory',
        operation: 'find',
        params: args,
      });
      expect(result.status).toBe(200);
      return result.body.data;
    };
    for (const find of [mcp, http]) {
      const view = await find(params);
      const full = await find({ ...params, full: true });
      expect(full._capped).toBeUndefined();
      expect(full.results.map((hit: { id: string }) => hit.id).sort()).toEqual([...ids].sort());
      const originalBytes = Buffer.byteLength(JSON.stringify(full));
      expect(originalBytes).toBeGreaterThan(ENVELOPE_DATA_BYTE_CAP);
      expect(ids).toContain(view.results[0]?.id);
      expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(ENVELOPE_DATA_BYTE_CAP);
      expect(view._capped).toMatchObject({
        capBytes: ENVELOPE_DATA_BYTE_CAP,
        originalBytes,
        fullView: expect.stringContaining('full=true'),
      });
      expect((await find({ ...params, limit: 1 }))._capped).toBeUndefined();
    }
  } finally {
    await env.cleanup();
    vi.unstubAllEnvs();
  }
});
