import { describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => '/mock/home',
}));
vi.mock('../discovery.js', () => ({ detectProvider: vi.fn(() => true) }));

import { detectProvider } from '../discovery.js';
import { negotiateBundledHost } from '../host-report.js';

describe('host detection path expansion', () => {
  it('expands $HOME before probing a provider configuration directory', () => {
    negotiateBundledHost('claude-code', undefined, '/repo');
    expect(detectProvider).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ type: 'file', pattern: '/mock/home/.claude' }),
      ]),
    );
  });
});
