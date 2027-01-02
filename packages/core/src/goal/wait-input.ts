/**
 * JSON and `@file` inputs for the durable goal-wait CLI (T15869).
 *
 * @module @cleocode/core/goal/wait-input
 * @task T15869
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { GoalWaitDescriptor, GoalWaitOutcome } from '@cleocode/contracts/goal-wait.js';
import { safeParseJson } from '../store/parsers.js';
import { GoalWaitStoreError } from './wait-store.js';

function readInput<T>(input: string, projectRoot: string, label: string): T {
  let text = input;
  if (input.startsWith('@')) {
    const path = isAbsolute(input.slice(1)) ? input.slice(1) : resolve(projectRoot, input.slice(1));
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      throw new GoalWaitStoreError(
        'E_WAIT_INPUT_FILE_UNREADABLE',
        `${label} file could not be read: ${path}`,
        `Create ${path} or pass the ${label.toLowerCase()} as inline JSON.`,
      );
    }
  }
  const value = safeParseJson<T>(text);
  if (!value || typeof value !== 'object') {
    throw new GoalWaitStoreError('E_WAIT_INPUT_INVALID', `${label} must be a JSON object.`);
  }
  return value;
}

/**
 * Parse a descriptor supplied as inline JSON or `@path/to/file.json`.
 *
 * @param input - Inline JSON or an `@file` reference.
 * @param projectRoot - Project root used to resolve a relative file reference.
 * @returns The parsed descriptor; storage validates its version and targets.
 */
export function readGoalWaitDescriptorInput(
  input: string,
  projectRoot: string,
): GoalWaitDescriptor {
  return readInput<GoalWaitDescriptor>(input, projectRoot, 'Goal wait descriptor');
}

/**
 * Parse a terminal outcome supplied as inline JSON or `@path/to/file.json`.
 *
 * @param input - Inline JSON or an `@file` reference.
 * @param projectRoot - Project root used to resolve a relative file reference.
 * @returns The parsed terminal outcome.
 */
export function readGoalWaitOutcomeInput(input: string, projectRoot: string): GoalWaitOutcome {
  return readInput<GoalWaitOutcome>(input, projectRoot, 'Goal wait outcome');
}
