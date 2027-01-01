/** Bounded read-only re-observation of a capture's uniquely owned systemd scope. @task T11993 */
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';

const OBSERVATION_BUDGET_MS = 1000;
const MAX_OBSERVATIONS = 3;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** A successful read proves a terminal state, never merely a vanished process group. */
type ScopeObservation = { terminal: true } | { terminal: false; diagnostic: string };

function classifyScopeObservation(result: SpawnSyncReturns<string>): ScopeObservation {
  if (result.error)
    return { terminal: false, diagnostic: 'manager observation failed or timed out' };
  if (result.signal !== null || result.status === null)
    return { terminal: false, diagnostic: 'manager observation did not exit normally' };
  // Only the two requested properties may contribute to the proof. Conflicting,
  // duplicate, malformed or unknown values are never accepted as terminal evidence.
  let load: string | undefined;
  let active: string | undefined;
  const lines = (result.stdout ?? '').split('\n');
  while (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const match = /^(LoadState|ActiveState)=([a-z-]+)$/.exec(line);
    if (!match) return { terminal: false, diagnostic: 'manager returned incomplete scope state' };
    if (match[1] === 'LoadState' && load === undefined) load = match[2];
    else if (match[1] === 'ActiveState' && active === undefined) active = match[2];
    else return { terminal: false, diagnostic: 'manager returned conflicting scope state' };
  }
  // systemctl may report a nonzero status for a collected/missing unit. Accept
  // that precise complete state pair only; a partial or generic missing-unit response is not proof.
  if (load === 'not-found' && (result.status === 0 || result.status === 1) && active === 'inactive')
    return { terminal: true };
  // A present unit must return both known properties and successful status.
  if (result.status === 0 && load === 'loaded' && (active === 'inactive' || active === 'failed'))
    return { terminal: true };
  if (
    active === 'active' ||
    active === 'activating' ||
    active === 'deactivating' ||
    active === 'reloading' ||
    active === 'refreshing'
  )
    return { terminal: false, diagnostic: `scope remains ${active}` };
  return { terminal: false, diagnostic: 'manager returned unverified scope state' };
}

/**
 * Re-observe only the exact capture-owned unit after its one kill request.
 * The manager can report active/deactivating (or no complete state) while the
 * transient scope is settling. A short independent read budget absorbs that
 * race without running the target or killing its scope again. No manager
 * output is copied into diagnostics (it can include ambient host details).
 */
export function observeOwnedScopeTerminal(unit: string, env: NodeJS.ProcessEnv): ScopeObservation {
  if (
    !unit.startsWith(`cleo-tool-${process.pid}-`) ||
    !/^cleo-tool-[1-9]\d*-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.scope$/.test(
      unit,
    )
  )
    return { terminal: false, diagnostic: 'refused a non-capture scope observation' };
  const deadline = performance.now() + OBSERVATION_BUDGET_MS;
  let last: ScopeObservation = {
    terminal: false,
    diagnostic: 'manager observation budget elapsed',
  };
  for (let attempt = 0; attempt < MAX_OBSERVATIONS; attempt++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const result = spawnSync(
      'systemctl',
      ['--user', 'show', unit, '--property=LoadState', '--property=ActiveState'],
      {
        env,
        timeout: remaining,
        // This timeout targets only the systemctl read subprocess, not the scope.
        killSignal: 'SIGKILL',
        maxBuffer: 4096,
        encoding: 'utf8',
      },
    );
    last = classifyScopeObservation(result);
    if (performance.now() >= deadline)
      return { terminal: false, diagnostic: 'manager observation budget elapsed' };
    if (last.terminal) return last;
    if (attempt + 1 < MAX_OBSERVATIONS) {
      const wait = Math.min(50 * (attempt + 1), Math.max(0, deadline - performance.now()));
      if (wait > 0) Atomics.wait(sleepCell, 0, 0, wait);
    }
  }
  return last;
}
