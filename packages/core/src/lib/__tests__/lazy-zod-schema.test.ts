/**
 * loadEsmSync / lazyModule / lazyZodSchema load on first use and return the
 * instance a static import gives (T15077).
 */

import { describe, expect, it } from 'vitest';
import { lazyModule, lazyZodSchema, loadEsmSync } from '../load-esm-sync.js';

describe('loadEsmSync', () => {
  it('loads zod as the ES module instance a static import gives', async () => {
    const loaded = loadEsmSync<typeof import('zod')>('zod');
    expect(loaded.z).toBe((await import('zod')).z);
  });

  it('throws for a specifier that does not resolve', () => {
    expect(() => loadEsmSync('@cleocode/no-such-package-t15077')).toThrow();
  });
});

describe('lazyModule', () => {
  it('returns the same module on every call', () => {
    const zod = lazyModule<typeof import('zod')>('zod');
    expect(zod()).toBe(zod());
  });
});

describe('lazyZodSchema', () => {
  it('builds the schema once, on first use, and validates with it', () => {
    let builds = 0;
    const shape = lazyZodSchema((z) => {
      builds += 1;
      return z.object({ version: z.literal(1) });
    });
    expect(builds).toBe(0);
    expect(shape().safeParse({ version: 1 }).success).toBe(true);
    expect(shape().safeParse({ version: 2 }).success).toBe(false);
    expect(builds).toBe(1);
  });
});
