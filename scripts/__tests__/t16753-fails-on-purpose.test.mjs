// Trial for T16753: fails on purpose, to show how repeat-run names a failed test. Never merge.
import { beforeAll, describe, expect, it } from 'vitest';

it('passes and must not be named', () => {
  expect(1).toBe(1);
});

it('fails on purpose, with a message of its own', () => {
  expect({ answer: 41 }).toEqual({ answer: 42 });
});

it('::error::a name that looks like a workflow command', () => {
  throw new Error('::warning::first line\nsecond line');
});

describe('a hook that fails on purpose', () => {
  beforeAll(() => {
    throw new Error('the hook failed on purpose');
  });
  it('is skipped by the hook', () => {});
});
