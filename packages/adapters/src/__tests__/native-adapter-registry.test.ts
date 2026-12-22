import { describe, expect, it } from 'vitest';
import { discoverProviders } from '../registry.js';

describe('discoverProviders', () => {
  it('loads every native harness factory with a bundled adapter manifest', async () => {
    const providers = await discoverProviders();
    expect([...providers.keys()].sort()).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'gemini-cli',
      'kimi',
      'opencode',
      'pi',
    ]);
    for (const [hostId, create] of providers) {
      const adapter = (await create()) as { initialize?: unknown };
      expect(adapter.initialize, hostId).toBeTypeOf('function');
    }
  });
});
