/**
 * `cleo doctor` line on the evidence folder (T16581). Nothing removes evidence
 * by itself, so its size has to be visible.
 *
 * @task T16581
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { formatBytes } from '@cleocode/utils';
import { EVIDENCE_FOLDER, getCleoHome } from '../paths.js';
import { measureDir } from '../store/portable-bundle-scan.js';
import type { HealthCheck } from './health.js';

/** Size from which the line is a warning. */
const LARGE_BYTES = 10 * 1024 ** 3;

/** Tasks named in the line, largest first. */
const NAMED_TASKS = 3;

/**
 * Size of the evidence of every project on this computer, with the largest tasks.
 *
 * @param home - CLEO home (tests).
 * @returns The check, or `null` when no evidence is kept.
 */
export function evidenceSizeHealthCheck(home: string = getCleoHome()): HealthCheck | null {
  const root = join(home, EVIDENCE_FOLDER);
  if (!existsSync(root)) return null;
  const folders = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name));
  try {
    const tasks = folders(root)
      .flatMap(folders)
      .map((path) => ({ path, ...measureDir(path) }))
      .sort((a, b) => b.bytes - a.bytes);
    if (tasks.length === 0) return null;
    const bytes = tasks.reduce((sum, task) => sum + task.bytes, 0);
    const partial = tasks.some((task) => !task.complete);
    const largest = tasks.slice(0, NAMED_TASKS);
    return {
      name: 'evidence_size',
      status: bytes >= LARGE_BYTES ? 'warn' : 'pass',
      message:
        `Evidence kept for ${tasks.length} task(s): ${partial ? 'at least ' : ''}${formatBytes(bytes)} in ${root}; ` +
        `largest: ${largest.map((task) => `${task.path} (${formatBytes(task.bytes)})`).join(', ')}`,
      details: { root, tasks: tasks.length, bytes, partial, largest },
    };
  } catch (err) {
    return {
      name: 'evidence_size',
      status: 'info',
      message: `The evidence in ${root} could not be measured: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
