/**
 * Shared utility for shelling out to the `cleo` CLI from Studio API endpoints.
 *
 * Uses child_process.spawn (NOT execFileSync) so long-running commands
 * (nexus analyze, nexus projects scan, etc.) do not block the event loop.
 * Stdout is buffered and the final JSON envelope is parsed on process exit.
 * Stderr is captured and surfaced on failure.
 *
 * @task T657
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Timeout for CLI commands in milliseconds. */
const CLI_TIMEOUT_MS = 60_000;

/** Optional execution overrides for {@link runCleoCli}. */
export interface RunCleoCliOptions {
  /** Working directory (and project root) for the spawned `cleo` process. */
  cwd?: string;
  /** Private document input for commands accepting --content -. */
  stdin?: string;
}

/** LAFS-style envelope returned by all `cleo … --json` commands. */
export interface CliEnvelope {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { message: string; code?: string };
  meta?: Record<string, unknown>;
}

/** Result returned by runCleoCli. */
export interface CliResult {
  ok: boolean;
  envelope: CliEnvelope | null;
  /** Raw stdout text (may be non-JSON on CLI error). */
  stdout: string;
  /** Raw stderr text. */
  stderr: string;
  /** OS exit code. */
  exitCode: number;
}

/**
 * Run a `cleo` CLI command and collect its output.
 *
 * Handles missing working directories and subprocess spawn errors cleanly
 * (never throws an unhandled `'error'` event or hangs until timeout).
 *
 * @param args - Arguments to pass to the `cleo` binary (e.g. `['nexus', 'analyze', '/path']`).
 * @param options - Optional execution overrides (such as target project `cwd`).
 * @returns A promise that resolves with the collected CLI output.
 *
 * @example
 * const result = await runCleoCli(['nexus', 'projects', 'remove', 'proj-123', '--json']);
 */
export function runCleoCli(args: string[], options?: RunCleoCliOptions): Promise<CliResult> {
  return new Promise((resolve) => {
    const cleoBin = process.env['CLEO_BIN'] ?? 'cleo';
    const cwd = options?.cwd?.trim() || undefined;

    if (cwd && !existsSync(cwd)) {
      resolve({
        ok: false,
        envelope: null,
        stdout: '',
        stderr: `Working directory does not exist: ${cwd}`,
        exitCode: -1,
      });
      return;
    }

    let settled = false;
    const finish = (result: CliResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cleoBin, args, {
        stdio: [options?.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(cwd
          ? {
              cwd,
              env: {
                ...process.env,
                CLEO_ROOT: cwd,
                CLEO_DIR: join(cwd, '.cleo'),
              },
            }
          : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finish({
        ok: false,
        envelope: null,
        stdout: '',
        stderr: `Failed to spawn ${cleoBin}: ${message}`,
        exitCode: -1,
      });
      return;
    }

    if (options?.stdin !== undefined && child.stdin) {
      // The CLI may refuse an argument and exit before consuming the body.
      child.stdin.on('error', () => child.kill('SIGTERM'));
      child.stdin.end(options.stdin);
    }

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({
        ok: false,
        envelope: null,
        stdout,
        stderr: stderr || 'CLI command timed out after 60s',
        exitCode: -1,
      });
    }, CLI_TIMEOUT_MS);

    child.on('error', (err: Error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        envelope: null,
        stdout,
        stderr: stderr || `Failed to spawn ${cleoBin}: ${err.message}`,
        exitCode: -1,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const exitCode = code ?? -1;

      let envelope: CliEnvelope | null = null;
      try {
        const trimmed = stdout.trim();
        if (trimmed.startsWith('{')) {
          envelope = JSON.parse(trimmed) as CliEnvelope;
        }
      } catch {
        // stdout was not valid JSON; keep envelope null
      }

      finish({
        ok: exitCode === 0 && (envelope?.success ?? true),
        envelope,
        stdout,
        stderr,
        exitCode,
      });
    });
  });
}
