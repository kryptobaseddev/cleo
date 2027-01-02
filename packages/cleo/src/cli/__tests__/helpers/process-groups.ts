/**
 * Process groups of the start-race fixture (T16384). Its programs run below init on purpose, so
 * nobody ends them when the vitest worker is killed: a guard beside the worker does.
 */
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';

/** Ends every listed group once the worker is gone; leaves when the list is removed. */
const GUARD =
  'while kill -0 "$1" 2>/dev/null; do [ -e "$2" ] || exit 0; sleep 1; done; while read -r group; do kill -s KILL -- "-$group" 2>/dev/null; done <"$2"; rm -f "$2"';
const groups = new Set<number>();
let list = '';

function save(): void {
  if (list) writeFileSync(list, [...groups].map((group) => `${group}\n`).join(''));
}

/** Signal a group; false when none of its processes runs any more. */
function signal(group: number, name: 'SIGKILL' | 0): boolean {
  try {
    process.kill(-group, name);
    return true;
  } catch {
    return false;
  }
}

/** {@link spawn} as the leader of a group of its own, which {@link endGroups} or the guard ends. */
export function spawnGroup(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const child = spawn(command, args, { ...options, detached: true });
  const group = child.pid;
  if (group === undefined) return child;
  groups.add(group);
  save();
  // An empty group's number may be given to a stranger: forget it.
  child.once('close', () => {
    if (!signal(group, 0) && groups.delete(group)) save();
  });
  return child;
}

/** Start the guard of this worker; `file` lists its groups until {@link endGroups}. */
export function guardGroups(file: string): void {
  list = file;
  save();
  spawn('/bin/sh', ['-c', GUARD, 'start-race-guard', String(process.pid), file], {
    detached: true,
    stdio: 'ignore',
  }).unref();
}

/** End what a test left running, and its guard. */
export function endGroups(): void {
  for (const group of groups) signal(group, 'SIGKILL');
  groups.clear();
  rmSync(list, { force: true });
  list = '';
}
