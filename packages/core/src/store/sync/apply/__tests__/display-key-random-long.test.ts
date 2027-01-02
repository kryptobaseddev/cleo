/**
 * The long random run (T16060), in its own file so it does not hold up a shard.
 *
 * @task T16060
 */

import { describe } from 'vitest';
import { randomRun } from './display-key-fixture.js';

describe('random edits end in equal stores, whatever the order (T16060)', () => {
  // This seed failed once while this was written.
  randomRun(['a', 'b', 'c'], 50, 25, 14);
});
