/**
 * Load an ES module synchronously, at the moment it is first needed (T15077).
 *
 * A static import makes every command pay for a module that only one branch
 * uses. Zod (about 75 modules) and the contracts schema modules built on it
 * were loaded by every store-opening command, read or write, because a few
 * store modules validated rare payloads (a recovery marker, a held sync op,
 * a structured acceptance gate) with schemas built at module load. Those
 * callers are synchronous, so `await import()` would make them async.
 * `require(esm)` loads the module on the spot instead.
 *
 * The specifier resolves with the `import` condition (`import.meta.resolve`),
 * so the result is the module instance a static import gives, and a schema
 * from it composes with schemas the caller already holds. The same pattern
 * loads drizzle's driver (`store/drizzle-node-sqlite.ts`) and the CLI's human
 * renderers (`packages/cleo/src/cli/lib/load-esm-sync.ts`).
 *
 * @module lib/load-esm-sync
 * @task T15077
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as Zod from 'zod';

const requireFromHere = createRequire(import.meta.url);

/**
 * Load `specifier` (a package specifier such as `@cleocode/contracts/ledger`)
 * and return its module namespace. Repeated calls return the cached module.
 *
 * @typeParam T - The module's namespace type, e.g. `typeof Ledger`.
 * @param specifier - Package specifier, resolved from this package.
 * @returns The module namespace.
 * @throws When the module cannot be resolved, or uses top-level await
 *   (`ERR_REQUIRE_ASYNC_MODULE`).
 * @example
 * ```ts
 * import type * as Ledger from '@cleocode/contracts/ledger';
 * const { LedgerOp } = loadEsmSync<typeof Ledger>('@cleocode/contracts/ledger');
 * ```
 */
export function loadEsmSync<T>(specifier: string): T {
  return requireFromHere(fileURLToPath(import.meta.resolve(specifier)));
}

/**
 * A memoised getter for a module namespace that is loaded on its first call.
 *
 * @typeParam T - The module's namespace type.
 * @param specifier - Package specifier, resolved from this package.
 * @returns A function returning the loaded module.
 * @example
 * ```ts
 * const ledger = lazyModule<typeof Ledger>('@cleocode/contracts/ledger');
 * ledger().LedgerOp.parse(body);
 * ```
 */
export function lazyModule<T>(specifier: string): () => T {
  let cached: T | undefined;
  return () => {
    cached ??= loadEsmSync<T>(specifier);
    return cached;
  };
}

/**
 * A memoised zod schema built on its first use: zod loads only when a payload
 * is validated, not when the module that declares the schema is imported.
 *
 * @typeParam S - The schema type `build` returns.
 * @param build - Builds the schema from zod's `z` namespace.
 * @returns A function returning the schema, built once.
 * @example
 * ```ts
 * const markerShape = lazyZodSchema((z) => z.object({ version: z.literal(1) }));
 * markerShape().safeParse(raw);
 * ```
 */
export function lazyZodSchema<S>(build: (z: typeof Zod.z) => S): () => S {
  let cached: S | undefined;
  return () => {
    cached ??= build(loadEsmSync<typeof Zod>('zod').z);
    return cached;
  };
}
