import { describe, expect, it } from 'vitest';
import { changedTests, MOST, withinOneMachine } from '../ci-changed-tests.mjs';

describe('changedTests (T16448)', () => {
  const files = {
    'packages/core/src/internal.ts': '',
    'packages/core/src/a/lock.ts': '',
    'packages/core/src/a/__tests__/lock.test.ts': "import { l } from '../lock.js';",
    'packages/core/src/a/__tests__/dynamic.test.ts': "const { l } = await import('../lock.js');",
    'packages/core/src/a/__tests__/barrel.test.ts': "import { l } from '@cleocode/core/internal';",
    'packages/core/src/a/__tests__/lock.integration.test.ts': "import { l } from '../lock.js';",
    'packages/cleo/src/__tests__/cli.test.ts': "import { l } from '@cleocode/core/a/lock';",
    'scripts/__tests__/ci.test.mjs': "read('.github/workflows/ci.yml');",
  };
  const select = (...changed) =>
    changedTests(Object.keys(files), changed, (f) => files[f]).map((f) => f.split('/').pop());

  it('takes a changed test and the tests that import a changed module directly', () => {
    expect(select('packages/core/src/a/__tests__/barrel.test.ts')).toEqual(['barrel.test.ts']);
    expect(select('packages/core/src/a/lock.ts')).toEqual([
      'cli.test.ts',
      'dynamic.test.ts',
      'lock.test.ts',
    ]);
  });

  it('takes the tests that name a changed file by its path', () => {
    expect(select('.github/workflows/ci.yml')).toEqual(['ci.test.mjs']);
  });

  it('runs only the changed test files when more are near than one machine can run', () => {
    const near = Array.from({ length: MOST }, (_, n) => `${n}.test.ts`);
    expect(withinOneMachine(near, ['1.test.ts', 'a.ts'])).toEqual(near);
    expect(withinOneMachine([...near, 'x.test.ts'], ['1.test.ts', 'a.ts'])).toEqual(['1.test.ts']);
  });

  it('a changed barrel or an unknown file selects nothing', () => {
    expect(select('packages/core/src/internal.ts')).toEqual([]);
    expect(select('README.md')).toEqual([]);
  });
});
