/**
 * Adaptive V8 heap cap for the `cleo` CLI (T14856).
 *
 * The CLI used to run under a fixed 1536 MB old-space cap, and the only way to
 * raise it was `CLEO_MAX_OLD_SPACE_MB`. On axiom-app's 3.1 GB store that cap
 * aborted `cleo add` (exit 134), and agents learned to export the variable as
 * a workaround. The cap is now read off the machine CLEO runs on:
 *
 * - a quarter of total RAM ({@link HEAP_CAP_RAM_FRACTION}),
 * - never above {@link HEAP_CAP_CEILING_MB} (the same ceiling the heavy-tool
 *   planner gives a single process, `defaultSingleProcessHeapMb`), so a
 *   runaway invocation still throws long before it can stall the host,
 * - never below the old fixed default {@link HEAP_CAP_FLOOR_MB}, so no host
 *   gets a smaller cap than before. The one exception is a host whose total
 *   RAM cannot hold it: there the floor is half of RAM.
 * - Under real memory pressure (free RAM below the share) the cap shrinks
 *   toward free RAM, but again never below the floor.
 *
 * `CLEO_MAX_OLD_SPACE_MB` still wins when it is set to a positive integer: an
 * optional override, never a requirement.
 *
 * Plain JavaScript with no imports beyond `node:os`, because the bin shim runs
 * before anything is built or loaded.
 *
 * @task T14856
 */

import { freemem, totalmem } from 'node:os';

/** The old fixed cap, in MB. The adaptive cap never drops below it on a normal host. */
export const HEAP_CAP_FLOOR_MB = 1536;
/** The highest cap chosen automatically, in MB. */
export const HEAP_CAP_CEILING_MB = 4096;
/** Share of total RAM the CLI may use as its old-space cap. */
export const HEAP_CAP_RAM_FRACTION = 0.25;
/** The smallest cap ever chosen automatically, in MB (tiny containers). */
export const HEAP_CAP_MIN_MB = 256;

const MIB = 1024 * 1024;

/**
 * Choose the CLI's V8 old-space cap.
 *
 * @param {{ totalBytes?: number, freeBytes?: number, env?: Record<string, string | undefined> }} [input]
 *   Host readings; each defaults to a live reading, so tests pass mocked values.
 * @returns {{ mb: number, source: 'env' | 'adaptive' | 'default', totalMb: number, freeMb: number, floorMb: number }}
 *   The cap in MB and where it came from.
 *
 * @example
 * resolveHeapCapMb({ totalBytes: 64 * 2 ** 30, freeBytes: 16 * 2 ** 30, env: {} }).mb; // 4096
 * resolveHeapCapMb({ totalBytes: 8 * 2 ** 30, freeBytes: 4 * 2 ** 30, env: {} }).mb;   // 2048
 */
export function resolveHeapCapMb(input = {}) {
  const env = input.env ?? process.env;
  const totalMb = Math.floor((input.totalBytes ?? safe(totalmem)) / MIB);
  const freeMb = Math.floor((input.freeBytes ?? safe(freemem)) / MIB);

  const requested = Number.parseInt(env.CLEO_MAX_OLD_SPACE_MB ?? '', 10);
  if (Number.isFinite(requested) && requested > 0) {
    return { mb: requested, source: 'env', totalMb, freeMb, floorMb: HEAP_CAP_FLOOR_MB };
  }
  if (!(totalMb > 0)) {
    // No reading (an unusual sandbox): keep the old fixed default.
    return { mb: HEAP_CAP_FLOOR_MB, source: 'default', totalMb, freeMb, floorMb: HEAP_CAP_FLOOR_MB };
  }

  const floorMb = Math.min(HEAP_CAP_FLOOR_MB, Math.max(HEAP_CAP_MIN_MB, Math.floor(totalMb / 2)));
  const share = Math.floor(totalMb * HEAP_CAP_RAM_FRACTION);
  let mb = Math.min(HEAP_CAP_CEILING_MB, Math.max(floorMb, share));
  // A cap is a ceiling, not an allocation; shrink it only under real pressure.
  if (freeMb > 0 && freeMb < mb) mb = Math.max(floorMb, freeMb);
  return { mb, source: 'adaptive', totalMb, freeMb, floorMb };
}

/** A host reading that never throws (`os` calls can fail in odd sandboxes). */
function safe(read) {
  try {
    const value = read();
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}
