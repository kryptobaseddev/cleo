/**
 * CLI field extraction context.
 *
 * Singleton that holds the resolved field extraction options for the current
 * CLI invocation. Set once in the Commander.js preAction hook; read by
 * dispatchFromCli() to apply field filtering and MVI control universally
 * across all commands.
 *
 * Delegates to @cleocode/lafs v1.5.0 resolveFieldExtraction()
 * for canonical conflict detection, flag parsing, and type resolution.
 * Mirrors the format-context.ts pattern for --json/--human/--quiet.
 *
 * @epic T4953
 * @task T4979
 */

import type { FieldExtractionInput, FieldExtractionResolution } from '@cleocode/lafs';
import { resolveFieldExtraction } from '@cleocode/lafs/fieldExtraction';

import { getProjectionOptOut } from './projection-context.js';

export type { FieldExtractionResolution as FieldContext };

let currentContext: FieldExtractionResolution = {
  mvi: 'minimal',
  mviSource: 'default',
  expectsCustomMvi: false,
};

/**
 * Set the field extraction context for this CLI invocation.
 * Called once from the preAction hook in src/cli/index.ts.
 */
export function setFieldContext(ctx: FieldExtractionResolution): void {
  currentContext = ctx;
}

/**
 * Get the current field extraction context.
 */
export function getFieldContext(): FieldExtractionResolution {
  return currentContext;
}

/**
 * Allow references inside a compact response only when the whole projected
 * record is returned. A standalone field may omit the reference target.
 */
export function allowsCompactProjection(): boolean {
  return (
    !getProjectionOptOut() &&
    !currentContext.field &&
    !currentContext.fields &&
    currentContext.mvi !== 'full'
  );
}

/**
 * Parse global field options from Commander.js parsed opts and resolve via
 * the canonical LAFS SDK resolver (conflict detection, type narrowing).
 */
export function resolveFieldContext(opts: Record<string, unknown>): FieldExtractionResolution {
  const input: FieldExtractionInput = {
    fieldFlag: typeof opts['field'] === 'string' ? opts['field'] : undefined,
    fieldsFlag: typeof opts['fields'] === 'string' ? opts['fields'] : undefined,
    mviFlag: typeof opts['mvi'] === 'string' ? opts['mvi'] : undefined,
  };
  return resolveFieldExtraction(input);
}

/**
 * Run an internal step of a composite command with the output pointer
 * (`--field`) suspended, restoring it afterwards.
 *
 * `--field` addresses the envelope of the command the caller typed. A command
 * that dispatches another operation as one of its steps (`cleo done` runs
 * `tasks.complete`) must not hand that pointer to the step: dispatch
 * middleware validates it against the step's own output contract and refuses
 * the step when the pointer names a field only the outer envelope has
 * (T12839 — `cleo done … --field /data/completed` recorded every gate, then
 * left the task pending). `--fields` / `--mvi` are left unchanged.
 *
 * @param step - The internal dispatch to run.
 * @returns The step's result.
 * @example
 * ```ts
 * const res = await withoutOutputPointer(() => dispatchRaw('mutate', 'tasks', 'complete', p));
 * ```
 * @task T12839
 */
export async function withoutOutputPointer<T>(step: () => Promise<T>): Promise<T> {
  const saved = currentContext;
  const { field: _field, ...rest } = saved;
  currentContext = rest;
  try {
    return await step();
  } finally {
    currentContext = saved;
  }
}
