/**
 * `@cleocode/core/goal`: the narrow, versioned seam the goal runtime
 * (`@cleocode/goal`, packages/goal) imports from core (ADR-097 A1 §1).
 *
 * The runtime declares core as a peerDependency and loads this module by
 * dynamic import only, never bundled, so a process holds one core. No other
 * core entry point imports it statically (gates 25 and 39). Today it carries
 * the goal/v1 contract runtime; the store, events, binding and rollup APIs of
 * the ADR's draft land here as they are built.
 *
 * @module @cleocode/core/goal
 * @epic T15359
 * @task T15397
 */

/** Version of the `@cleocode/core/goal` seam; bumped on a breaking change. */
export const GOAL_API_VERSION = 1 as const;

/** The goal/v1 contract runtime: parse, render, lock, ADR guard and helpers. */
export * as contract from './contract/index.js';
