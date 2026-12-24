import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCleoRpcGrantStore } from '../rpc-grant-usage.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

describe('cleo-rpc durable grant usage', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('consumes grant and confirm jtis atomically and replays the stored result', async () => {
    const store = createCleoRpcGrantStore(env.tempDir);
    const uses = [
      {
        jti: 'grant-1',
        operationKey: 'op-1',
        fingerprint: 'fp-1',
        expiresAt: '2099-01-01',
        delegationRuleId: 'rule-claim-override',
        delegatorOwnerId: 'owner-1',
      },
      { jti: 'confirm-1', operationKey: 'op-1', fingerprint: 'fp-1', expiresAt: '2099-01-01' },
    ];
    expect(await store.consume(uses)).toBe('started');
    expect(await store.consume(uses)).toBe('exists');
    expect(await store.getByJti('grant-1')).toEqual({
      operationKey: 'op-1',
      fingerprint: 'fp-1',
      delegationRuleId: 'rule-claim-override',
      delegatorOwnerId: 'owner-1',
    });
    expect(await store.getByOperationKey('op-1')).toEqual({
      fingerprint: 'fp-1',
      responseJson: null,
    });
    expect(await store.getOperationJtis('op-1')).toEqual(['grant-1', 'confirm-1']);
    const response = JSON.stringify({ success: true, data: { applied: true } });
    await store.put(uses, response);
    expect(await store.getByOperationKey('op-1')).toEqual({
      fingerprint: 'fp-1',
      responseJson: response,
    });
  });

  it('keeps every jti distinct while allowing one operation to consume two tickets', async () => {
    const store = createCleoRpcGrantStore(env.tempDir);
    const first = [
      { jti: 'grant-1', operationKey: 'op-1', fingerprint: 'fp-1', expiresAt: '2099-01-01' },
      { jti: 'confirm-1', operationKey: 'op-1', fingerprint: 'fp-1', expiresAt: '2099-01-01' },
    ];
    await store.consume(first);
    await expect(
      store.consume([
        { jti: 'grant-1', operationKey: 'op-2', fingerprint: 'fp-2', expiresAt: '2099-01-01' },
      ]),
    ).resolves.toBe('exists');
    expect(await store.getByOperationKey('op-2')).toBeNull();
    await store.put(first, '{"success":true}');
    expect(await store.getByOperationKey('op-1')).toMatchObject({
      responseJson: '{"success":true}',
    });
  });
});
