/**
 * Regression tests: CleoError fix hints on task-layer throws.
 *
 * Each test invokes a core function with invalid input and asserts that
 * the thrown CleoError carries:
 *   - options.fix   — a non-empty string with a concrete recovery action
 *   - options.details.field — the specific field that failed
 *
 * @task T341
 * @epic T335
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CleoError } from '../../errors.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { resetDbState } from '../../store/sqlite.js';
import {
  addTask,
  validateDepends,
  validateLabels,
  validatePhaseFormat,
  validateSize,
  validateStatus,
  validateTaskType,
  validateTitle,
} from '../add.js';
import { findTasks } from '../find.js';
import { showLabelTasks } from '../labels.js';
import { showTask } from '../show.js';

// ---------------------------------------------------------------------------
// Helper: assert a CleoError has fix + details
// ---------------------------------------------------------------------------

function assertErrorHints(
  fn: () => unknown,
  opts: { fixIncludes?: string; detailsField?: string },
): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CleoError);
  const e = caught as CleoError;
  expect(e.fix).toBeTruthy();
  if (opts.fixIncludes) {
    expect(e.fix).toContain(opts.fixIncludes);
  }
  if (opts.detailsField) {
    expect(e.details).toBeDefined();
    expect(e.details!.field).toBe(opts.detailsField);
  }
}

async function assertAsyncErrorHints(
  fn: () => Promise<unknown>,
  opts: { fixIncludes?: string; fixEquals?: string; detailsField?: string },
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(CleoError);
  const e = caught as CleoError;
  expect(e.fix).toBeTruthy();
  if (opts.fixIncludes) {
    expect(e.fix).toContain(opts.fixIncludes);
  }
  if (opts.fixEquals) {
    expect(e.fix).toBe(opts.fixEquals);
  }
  if (opts.detailsField) {
    expect(e.details).toBeDefined();
    expect(e.details!.field).toBe(opts.detailsField);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('error-hints: validateTitle', () => {
  // T14867: a missing title only the caller can write. A `cleo add "<title>"`
  // placeholder fix would run verbatim and file a junk task, so there is none.
  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('%s title — no placeholder fix, message says to pass a title, field=title', (_, title) => {
    let caught: unknown;
    try {
      validateTitle(title);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CleoError);
    const e = caught as CleoError;
    expect(e.fix).toBeUndefined();
    expect(e.recovery()).toEqual({ retryable: false, fix: null });
    expect(e.message).toContain('pass a non-empty title');
    expect(e.details?.field).toBe('title');
  });

  it('title too long — fix mentions 200, field=title, details has expected/actual', () => {
    let caught: unknown;
    try {
      validateTitle('a'.repeat(201));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CleoError);
    const e = caught as CleoError;
    expect(e.fix).toContain('200');
    expect(e.details).toBeDefined();
    expect(e.details!.field).toBe('title');
    expect(e.details!.expected).toBe(200);
    expect(e.details!.actual).toBe(201);
  });
});

describe('error-hints: validateStatus', () => {
  it('invalid status — fix mentions --status, field=status', () => {
    assertErrorHints(() => validateStatus('broken'), {
      fixIncludes: '--status',
      detailsField: 'status',
    });
  });
});

describe('error-hints: validateSize', () => {
  it('invalid size — fix mentions --size, field=size', () => {
    assertErrorHints(() => validateSize('giant'), {
      fixIncludes: '--size',
      detailsField: 'size',
    });
  });
});

describe('error-hints: validateTaskType', () => {
  it('invalid type — fix mentions --type, field=type', () => {
    assertErrorHints(() => validateTaskType('mega-task'), {
      fixIncludes: '--type',
      detailsField: 'type',
    });
  });
});

describe('error-hints: validateLabels', () => {
  it('invalid label — fix mentions pattern, field=labels', () => {
    assertErrorHints(() => validateLabels(['UPPERCASE']), {
      fixIncludes: '^[a-z]',
      detailsField: 'labels',
    });
  });
});

describe('error-hints: validatePhaseFormat', () => {
  it('invalid phase — fix mentions pattern, field=phase', () => {
    assertErrorHints(() => validatePhaseFormat('UPPER_CASE'), {
      fixIncludes: '^[a-z]',
      detailsField: 'phase',
    });
  });
});

describe('error-hints: validateDepends (sync helper)', () => {
  // T14867: the fix is the exact lookup, never prose.
  it('invalid dep ID format — fix is the exact lookup, field=depends', () => {
    let caught: unknown;
    try {
      validateDepends(['invalid'], []);
    } catch (err) {
      caught = err;
    }
    expect((caught as CleoError).fix).toBe('cleo find invalid');
    expect((caught as CleoError).details?.field).toBe('depends');
  });

  it('a loosely written dep id — fix looks up its canonical form', () => {
    let caught: unknown;
    try {
      validateDepends(['t0123'], []);
    } catch (err) {
      caught = err;
    }
    expect((caught as CleoError).fix).toBe('cleo find T0123');
  });

  it('dep not found — fix mentions cleo find, field=depends', () => {
    assertErrorHints(() => validateDepends(['T999'], []), {
      fixIncludes: 'find',
      detailsField: 'depends',
    });
  });
});

// ---------------------------------------------------------------------------
// Anti-hallucination throw (add.ts line ~436)
// ---------------------------------------------------------------------------

describe('error-hints: anti-hallucination (title === description)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    resetDbState();
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('throws with fix mentioning --desc, field=description', async () => {
    await assertAsyncErrorHints(
      () =>
        addTask(
          {
            title: 'same text',
            description: 'same text',
            // Bypass the T11811 strict-spine containment guard so this case isolates
            // the anti-hallucination (title===description) issue — otherwise the
            // combined error reports field='multiple' instead of 'description'.
            skipContainmentInvariant: true,
          },
          env.tempDir,
          env.accessor,
        ),
      // T14867: the caller's own command with the copied description dropped.
      { fixEquals: "cleo add --title 'same text'", detailsField: 'description' },
    );
  });
});

// ---------------------------------------------------------------------------
// findTasks — query required
// ---------------------------------------------------------------------------

describe('error-hints: findTasks (query required)', () => {
  it('missing query — fix mentions cleo find, field=query', async () => {
    await assertAsyncErrorHints(() => findTasks({}), {
      fixIncludes: 'cleo find',
      detailsField: 'query',
    });
  });
});

// ---------------------------------------------------------------------------
// showTask — task ID required
// ---------------------------------------------------------------------------

describe('error-hints: showTask (id required)', () => {
  it('empty id — fix mentions cleo show, field=taskId', async () => {
    await assertAsyncErrorHints(() => showTask(''), {
      fixIncludes: 'cleo show',
      detailsField: 'taskId',
    });
  });
});

// ---------------------------------------------------------------------------
// showLabelTasks — no tasks with label
// ---------------------------------------------------------------------------

describe('error-hints: showLabelTasks (label not found)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    resetDbState();
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('no tasks with label — fix mentions cleo labels, field=label', async () => {
    await assertAsyncErrorHints(
      () => showLabelTasks('nonexistent-label', env.tempDir, env.accessor),
      { fixIncludes: 'cleo labels', detailsField: 'label' },
    );
  });
});
