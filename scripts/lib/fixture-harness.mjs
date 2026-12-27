/**
 * A stand-in agent harness for the lead recovery rehearsal (T15656). The rehearsal
 * copies it to `bin/claude.mjs` in its sandbox, because CLEO recognises a harness by
 * its program name and records its pid. Every command an agent runs is a child of this
 * process, so killing it is the crash CLEO has to recover from.
 * @module scripts/lib/fixture-harness
 */
import { spawn, spawnSync } from 'node:child_process';

const running = new Set();
const ps = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' });
const ownGroup = Number(ps.stdout);

/** The guard of core's safe-signal, written out: a copy of this file cannot import repo code. */
function canSignalGroup(pid) {
  return Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== ownGroup;
}

/** Kill a command with what it started: the CLI is a child of its launcher. */
function killAll(child) {
  try {
    if (canSignalGroup(child.pid)) process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

// The rehearsal went away: take the active command along, then exit.
process.on('disconnect', () => {
  for (const child of running) killAll(child);
  process.exit();
});

process.on('message', ({ id, file, args, env, input, fault }) => {
  const child = spawn(file, args, {
    env,
    detached: true,
    // The injected fault reports through its own pipe before it kills the command.
    stdio: fault ? ['ignore', 'ignore', 'ignore', 'pipe'] : ['pipe', 'pipe', 'ignore'],
  });
  running.add(child);
  let stdout = '';
  child.stdio[fault ? 3 : 1].setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    if (stdout.length > 8 * 1024 * 1024) killAll(child);
  });
  child.stdin?.on('error', () => {}).end(input);
  child.on('close', (status, signal) => {
    running.delete(child);
    if (process.connected) process.send({ id, status, signal, stdout });
  });
});
