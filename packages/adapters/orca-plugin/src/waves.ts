import type { OrcaWorkerApi } from 'orca/worker';

import { type CleoRunner, failure, isRecord, isTaskId } from './cleo-cli.ts';
import type { CleoFailure, WavePlan, WorkspaceSelection } from './protocol.ts';

/** Keep the panel response bounded, including for a large or malformed epic. */
export function toWavePlan(data: Record<string, unknown>, epicId: string): WavePlan | CleoFailure {
  const malformed = failure('malformed-envelope', 'CLEO returned an invalid dependency wave plan.');
  const records = data['waves'];
  if (data['epicId'] !== epicId || !Array.isArray(records)) return malformed;
  const waves: WavePlan['waves'] = [];
  let remaining = 100;
  let truncated = false;
  for (const row of records) {
    if (waves.length >= 100 || remaining === 0) {
      truncated = true;
      break;
    }
    if (!isRecord(row) || !Array.isArray(row['tasks'])) return malformed;
    const number = row['waveNumber'];
    const status = row['status'];
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || typeof status !== 'string') {
      return malformed;
    }
    const tasks: WavePlan['waves'][number]['tasks'] = [];
    for (const task of row['tasks']) {
      if (remaining === 0) {
        truncated = true;
        break;
      }
      if (!isRecord(task)) return malformed;
      const { id, title, status, ready, blockedBy } = task;
      if (
        !isTaskId(id) ||
        typeof title !== 'string' ||
        typeof status !== 'string' ||
        typeof ready !== 'boolean' ||
        !Array.isArray(blockedBy) ||
        !blockedBy.every(isTaskId)
      ) {
        return malformed;
      }
      if (blockedBy.length > 20) truncated = true;
      tasks.push({
        id,
        title: title.slice(0, 200),
        status: status.slice(0, 40),
        ready,
        blockedBy: blockedBy.slice(0, 20),
      });
      remaining--;
    }
    waves.push({ number, status: status.slice(0, 40), tasks });
  }
  return { ok: true, epicId, waves, truncated };
}

/** Read dependency waves only after rechecking the selected local workspace. */
export function registerWaves(
  orca: OrcaWorkerApi,
  run: CleoRunner,
  directory: (selection: WorkspaceSelection, signal: AbortSignal) => Promise<string>,
): void {
  orca.panels.handle('cleo.waves', async (input, { signal }) => {
    if (!input || !isTaskId(input.epicId)) return failure('invalid-request', 'Choose a CLEO epic.');
    const cwd = await directory(input.selection, signal);
    const answer = await run(['deps', 'waves', input.epicId], { cwd, signal });
    return answer.ok ? toWavePlan(answer.data, input.epicId) : answer;
  });
}
