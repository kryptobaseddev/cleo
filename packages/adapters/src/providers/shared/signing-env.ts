/**
 * Child-process signing-token hygiene and pre-exec registration gate for every
 * provider spawn adapter (T15383).
 *
 * 1. Strips EVERY legacy bearer signing-secret variable
 *    (`CLEO_SIGNING_ADMIN_TOKEN`, `CLEO_SIGNING_TOKEN`,
 *    `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from `baseEnv` and `childOverrides` so a
 *    spawned agent NEVER inherits or receives bearer signing tokens — only the
 *    broker address (`CLEO_SIGNING_BROKER_SOCKET`).
 * 2. {@link createSpawnExecGate}: wraps a POSIX child spawn in an in-place
 *    `exec "$@"` release-file barrier so the child process starts paused
 *    BEFORE running any agent binary, preserves its exact PID and kernel
 *    startTime across `exec`, lets the orchestrator register `(pid, startTime)`
 *    on the signing broker first, and kills the child if registration fails.
 *
 * @module adapters/providers/shared/signing-env
 * @task T15383
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNING_SENSITIVE_ENV_KEYS } from '@cleocode/contracts/signing-identity.js';
import { getCleoScratchRoot } from '@cleocode/paths';

const SENSITIVE_SIGNING_KEYS: ReadonlySet<string> = new Set(SIGNING_SENSITIVE_ENV_KEYS);

/**
 * Check whether `env` contains any bearer signing secret variable that must be
 * scrubbed before spawning a child process.
 *
 * @param env - Candidate environment map.
 * @returns `true` if at least one sensitive signing env key is defined.
 * @task T15383
 */
export function hasSigningSecrets(env: Readonly<Record<string, string | undefined>>): boolean {
  for (const key of SIGNING_SENSITIVE_ENV_KEYS) {
    if (env[key] !== undefined) return true;
  }
  return false;
}

/**
 * Return a copy of `env` with every signing secret variable removed.
 *
 * @param env - Candidate environment map.
 * @returns Sanitized environment map with zero signing secrets.
 * @task T15383
 */
export function stripSigningSecrets(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SENSITIVE_SIGNING_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Merge a parent process environment with explicit per-child overrides while
 * guaranteeing that NO bearer signing secret (`CLEO_SIGNING_ADMIN_TOKEN`,
 * `CLEO_SIGNING_TOKEN`, `CLEO_SIGNING_BOOTSTRAP_TOKEN`) is inherited or
 * exported into the child.
 *
 * @param baseEnv - Parent environment (typically `process.env`).
 * @param childOverrides - Explicit per-child overrides (at most `CLEO_SIGNING_BROKER_SOCKET`).
 * @returns Sanitized child environment safe to pass to `child_process.spawn`.
 * @task T15383
 */
export function mergeSanitizedChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  childOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const merged = stripSigningSecrets(baseEnv);
  if (!childOverrides) return merged;
  for (const [key, value] of Object.entries(childOverrides)) {
    if (value === undefined) continue;
    // T15383: never inject any bearer signing token into child environments;
    // identity is strictly process-tree-bound via CLEO_SIGNING_BROKER_SOCKET.
    if (SENSITIVE_SIGNING_KEYS.has(key)) {
      delete merged[key];
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * List of signing secret env keys that external terminal launchers (such as
 * Orca) MUST explicitly unset in spawned terminals.
 */
export const SIGNING_UNSET_ENV_KEYS: readonly string[] = [...SIGNING_SENSITIVE_ENV_KEYS];

/** Scratch-directory allocator/releaser backed by core's `allocateScratch`/`releaseScratch` (T15068 / T15383). */
export interface SpawnScratchAllocator {
  readonly allocate: (owner: string, purpose: string) => string;
  readonly release: (dir: string) => void;
}

/** Handle for a pre-exec POSIX spawn barrier (T15383). */
export interface SpawnExecGate {
  /** Wrapped executable (`/bin/sh`). */
  readonly command: string;
  /** Wrapped argv that waits for `releaseFile`, then `exec`s the target binary in place. */
  readonly args: string[];
  /** Private `0o700` gate directory (allocated via core scratch API when supplied). */
  readonly gateDir: string;
  /**
   * Create the release marker so the paused child `exec`s its target binary,
   * wait briefly for the shell barrier's ack, and immediately release the
   * scratch directory (T15383).
   */
  release(): Promise<void>;
  /** Release the private gate directory immediately (idempotent). */
  cleanup(): void;
}

/**
 * Create a POSIX pre-exec release-file barrier so a newly spawned child process
 * stays paused at its initial `/bin/sh` process (preserving exact PID and
 * kernel startTime across `exec "$@"`) until the signing broker registers it.
 *
 * Allocates the gate directory through core's scratch API (`allocateScratch` /
 * `releaseScratch`, gate 45) when `scratch` is supplied, and releases the
 * scratch directory automatically as soon as the child acknowledges release
 * (or immediately on `cleanup()` if registration fails).
 *
 * @param targetCommand - Target harness binary to `exec` once released.
 * @param targetArgs - Target harness argv.
 * @param scratch - Optional core scratch allocator/releaser.
 * @returns Gate handle with `command`, `args`, `release()`, and `cleanup()`.
 * @task T15383
 */
export function createSpawnExecGate(
  targetCommand: string,
  targetArgs: readonly string[],
  scratch?: SpawnScratchAllocator,
): SpawnExecGate {
  const gateDir = scratch
    ? scratch.allocate('adapters/spawn-gate', 'pre-exec-barrier')
    : (() => {
        const dir = join(
          getCleoScratchRoot(),
          `cleo-spawn-gate-${process.pid}-${randomBytes(8).toString('hex')}`,
        );
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
      })();
  chmodSync(gateDir, 0o700);
  const releaseFile = join(gateDir, 'release');
  const ackFile = `${releaseFile}.ack`;
  const script = 'while [ ! -f "$1" ]; do sleep 0.01; done; : > "$1.ack"; shift; exec "$@"';
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (scratch) {
      scratch.release(gateDir);
    } else {
      rmSync(gateDir, { recursive: true, force: true });
    }
  };
  return {
    command: '/bin/sh',
    args: ['-c', script, 'cleo-spawn-gate', releaseFile, targetCommand, ...targetArgs],
    gateDir,
    release: async () => {
      writeFileSync(releaseFile, '1', { mode: 0o600 });
      // Wait up to 500ms for the barrier shell to ack before `exec "$@"`,
      // then release the scratch dir immediately so no gate dir lingers.
      const deadline = Date.now() + 500;
      while (!existsSync(ackFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      cleanup();
    },
    cleanup,
  };
}
