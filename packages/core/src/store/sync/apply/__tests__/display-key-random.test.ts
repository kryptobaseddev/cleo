/**
 * Random edits on two and three devices that give the same numbers and places
 * twice end in equal stores (T16060).
 *
 * @task T16060
 */

import { describe } from 'vitest';
import { randomRun } from './display-key-fixture.js';

describe('random edits end in equal stores, whatever the order (T16060)', () => {
  // Each seed failed once while this was written.
  for (const seed of [511, 528]) randomRun(['a', 'b'], 3, 6, seed);
  for (const seed of [203, 211, 226, 237, 252, 645, 8120]) randomRun(['a', 'b', 'c'], 3, 6, seed);
});
