/**
 * Adapter-local spawn-args builder for per-session suite containment (T11998).
 *
 * This module provides a self-contained copy of the systemd-run argv builder
 * for use inside `packages/adapters/`, which cannot import from
 * `packages/core/` (that would create a circular dependency since core depends
 * on adapters).
 *
 * ## Relationship to `packages/core/src/resources/spawn-wrapper.ts`
 *
 * The canonical SSoT for systemd-run argv construction is in core (T11993).
 * This module is a DELIBERATE LOCAL COPY scoped to the adapter layer, kept
 * in sync by the skill-drift gate.  It follows the same design decisions:
 *   - `cleo.slice` placement
 *   - `MemoryMax=32G` hard cap (P1 staged value)
 *   - `MemorySwapMax=0`
 *   - Selective `ManagedOOMPreference=avoid` (daemon/db only)
 *   - Core suppression via `ulimit -c 0` (NOT LimitCORE=0 — invalid on scopes)
 *   - `_forceSystemdRunAvailable()` test hook
 *
 * When the core SSoT changes, update this file in the same PR.
 *
 * ## Why a copy?
 *
 * The dependency direction is `core → adapters`.  Adding `core` to adapters'
 * deps would create a cycle.  Extracting to a third package is a separate
 * refactor task; for P1 the local copy is the right trade-off.
 *
 * @module agent-spawn-wrapper
 * @task T11998
 * @epic T11992
 * @see packages/core/src/resources/spawn-wrapper.ts (canonical SSoT)
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { AgentContainmentMode, AgentSuiteOwnership } from '@cleocode/contracts';
import { resolveSpawnInvocation } from '@cleocode/paths';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The systemd user slice that all cleo agent scope sessions are placed under. */
export const CLEO_SLICE = 'cleo.slice' as const;

/** Default MemoryMax for agent scopes (P1 staged value). */
const DEFAULT_MEMORY_MAX = '32G' as const;

// ---------------------------------------------------------------------------
// Availability probe
// ---------------------------------------------------------------------------

/** What a test wants the probe to say. */
let _systemdRunAvailable: boolean | undefined;

/** Whether the pgid-demotion log line has been emitted for this process. */
let _demotionLogged = false;

/** Counter for unique scope discriminators within this process. */
let _scopeCounter = 0;

/**
 * Check whether `systemd-run --user` is usable on this host.
 *
 * Returns `false` on non-Linux, when systemd-run is absent, or when
 * DBUS_SESSION_BUS_ADDRESS / XDG_RUNTIME_DIR are absent.
 */
function hasSystemdRun(): boolean {
  if (_systemdRunAvailable !== undefined) return _systemdRunAvailable;
  if (process.platform !== 'linux') return false;
  // The program alone is not enough: without the user's bus, as in a service or cron job, the
  // scope fails after the start was reported, and the agent never runs (T16849). Asked for every
  // start: the bus can go while a daemon lives on.
  const answers = (command: string, args: string[]) =>
    spawnSync(command, args, { stdio: 'ignore', timeout: 1000 }).status === 0;
  return (
    Boolean(process.env['DBUS_SESSION_BUS_ADDRESS'] || process.env['XDG_RUNTIME_DIR']) &&
    answers('systemd-run', ['--version']) &&
    answers('systemctl', ['--user', 'show-environment'])
  );
}

/**
 * Force the systemd-run availability for tests.
 *
 * @param available - `true` = systemd path, `false` = pgid fallback.
 */
export function _forceSystemdRunAvailable(available: boolean): void {
  _systemdRunAvailable = available;
}

// ---------------------------------------------------------------------------
// Memory helpers
// ---------------------------------------------------------------------------

/**
 * Read /proc/meminfo MemTotal in bytes.  Returns 32 GiB as a safe fallback.
 */
function readMemTotalBytes(): number {
  if (process.platform !== 'linux') return 32 * 1024 * 1024 * 1024;
  try {
    const raw = readFileSync('/proc/meminfo', 'utf8');
    const m = raw.match(/^MemTotal:\s+(\d+)\s+kB/m);
    if (m?.[1]) return parseInt(m[1], 10) * 1024;
  } catch {
    // ignore
  }
  return 32 * 1024 * 1024 * 1024;
}

// ---------------------------------------------------------------------------
// Build result
// ---------------------------------------------------------------------------

/**
 * Result of building the spawn argv for an agent session.
 *
 * Carries both the launch command/args AND the ownership handle that must
 * be persisted in the tracking record for use by {@link reapAgentSuite}.
 */
export interface AgentSpawnArgs {
  /** Command to execute (e.g. `'systemd-run'` or `'sh'` or the real binary). */
  command: string;
  /** Full argument list. */
  args: string[];
  /**
   * Set (`true`) only when win32 launches a `.cmd`/`.bat` CLI through
   * cmd.exe; pass it to `spawn` so the pre-quoted line is not re-quoted.
   */
  windowsVerbatimArguments?: boolean;
  /**
   * Ownership handle to persist in the session tracking record.
   *
   * Pass this to {@link reapAgentSuite} on session end.
   */
  ownership: AgentSuiteOwnership;
}

// ---------------------------------------------------------------------------
// Main API
// ---------------------------------------------------------------------------

/**
 * Build the argv for spawning a claude agent session with containment.
 *
 * When systemd is available the agent is placed in a transient scope under
 * `cleo.slice`.  Otherwise it falls back to a setsid process-group spawn
 * (the caller is responsible for passing `{ detached: true }` to
 * `child_process.spawn` so a new pgid is created).
 *
 * Core suppression is applied via `ulimit -c 0` (NOT `LimitCORE=0` — that is
 * a service-unit EXEC property and is rejected by `systemd-run --scope`).
 *
 * @param command - The executable to run (e.g. `'claude'`).
 * @param args - Arguments for the executable.
 * @param scopeId - Optional discriminator appended to the unit name (e.g. a
 *   task ID or instance ID) so concurrent sessions are addressable.
 * @param ownGroup - Use no systemd scope: the process leads a group of its own, so that whoever
 *   ends it can reach all it started without systemd. It has no memory limit then (T16869).
 * @returns Build result with spawn command/args and the ownership handle.
 */
export function buildAgentSpawnArgs(
  command: string,
  args: readonly string[],
  scopeId?: string,
  ownGroup = false,
): AgentSpawnArgs {
  if (ownGroup || !hasSystemdRun()) {
    // T12621: pgid is the expected mode off Linux, so only a Linux debug run hears about it.
    if (
      !ownGroup &&
      !_demotionLogged &&
      process.platform === 'linux' &&
      process.env['CLEO_DEBUG']
    ) {
      _demotionLogged = true;
      process.stderr.write(
        '[cleo:agent-spawn-wrapper] systemd-run unavailable — ' +
          'falling back to plain pgid (detached) spawn; no cgroup containment\n',
      );
    }

    // pgid fallback: wrap with ulimit -c 0 for core suppression on POSIX.
    // Windows has no `sh`/`ulimit` and writes no core files, so the command
    // is spawned directly there (T12604).
    // The caller MUST pass { detached: true } to spawn() so that Node creates
    // a new session+pgid for this child.
    // On win32 the CLI is resolved to its absolute path and a `.cmd` shim is
    // routed through cmd.exe with injection-safe quoting (T12618).
    if (process.platform === 'win32') {
      const inv = resolveSpawnInvocation(command, args);
      return {
        command: inv.file,
        args: inv.args,
        ...(inv.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ownership: { mode: 'pgid' as AgentContainmentMode },
      };
    }
    return {
      command: 'sh',
      args: ['-c', 'ulimit -c 0; exec "$@"', 'sh', command, ...args],
      ownership: {
        mode: 'pgid' as AgentContainmentMode,
        // pgid is populated after spawn; the caller patches it via the
        // returned child.pid (which is the pgid leader when detached: true).
      },
    };
  }

  // Systemd path: build a transient scope under cleo.slice.
  const totalBytes = readMemTotalBytes();
  const maxStr = DEFAULT_MEMORY_MAX; // P1: absolute string, no fraction logic needed

  const counter = ++_scopeCounter;
  const discriminator = scopeId
    ? scopeId.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 40)
    : String(counter);
  const unitName = `cleo-agent-session-${discriminator}.scope`;

  // Resolve MemoryMax fraction if needed (P1 uses absolute string, so passthrough).
  void totalBytes; // suppress unused-var for future fraction support

  const wrapArgs: string[] = [
    '--user',
    '--scope',
    `--slice=${CLEO_SLICE}`,
    `--unit=${unitName}`,
    '-p',
    `MemoryMax=${maxStr}`,
    '-p',
    'MemorySwapMax=0',
    // NOTE: ManagedOOMPreference=avoid is NOT set for agent sessions —
    // only daemon/db scope classes (write-txn holders) get 'avoid'.
    // See spawn-wrapper.ts OOM_AVOID_CLASSES and the module TSDoc for rationale.
    '--',
    'sh',
    '-c',
    'ulimit -c 0; exec "$@"',
    'sh',
    command,
    ...args,
  ];

  return {
    command: 'systemd-run',
    args: wrapArgs,
    ownership: {
      mode: 'systemd' as AgentContainmentMode,
      unitName,
      // pgid is populated after spawn; caller patches via child.pid.
    },
  };
}
