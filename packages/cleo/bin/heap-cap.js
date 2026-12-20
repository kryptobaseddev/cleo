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

import { readFileSync } from 'node:fs';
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
 * @param {{ totalBytes?: number, freeBytes?: number, limitBytes?: number, limitUsedBytes?: number, env?: Record<string, string | undefined> }} [input]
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
  const hostTotal = input.totalBytes ?? safe(totalmem);
  // T14856: inside a container the cgroup limit, not the host's RAM, bounds us.
  const limit = input.limitBytes ?? readCgroupLimitBytes();
  const totalBytes = limit > 0 && (hostTotal <= 0 || limit < hostTotal) ? limit : hostTotal;
  const totalMb = Math.floor(totalBytes / MIB);
  let freeBytes = input.freeBytes ?? readAvailableBytes();
  if (limit > 0 && totalBytes === limit) {
    // Under a cgroup limit, free memory is the limit minus what the cgroup uses.
    const used = input.limitUsedBytes ?? readCgroupUsedBytes();
    if (used >= 0) freeBytes = Math.max(0, limit - used);
  }
  const freeMb = Math.floor(freeBytes / MIB);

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

/**
 * Memory this process may actually use, in bytes: the larger of os.freemem()
 * and Node's process.availableMemory() (free plus reclaimable cache, T14856).
 * macOS reports most reclaimable memory as used, so os.freemem() alone can
 * read under 100 MB on an idle 64 GB Mac and shrink the cap for no reason.
 *
 * Both readings are taken once, here; the readers are injectable so a caller
 * (the test) compares against the same sample, never a later live one (T15182).
 *
 * @param {() => number} [readFree] free-memory reader, os.freemem by default.
 * @param {(() => number) | null} [readAvailable] available-memory reader,
 *   process.availableMemory by default (null on Node versions without it).
 * @returns {number} bytes available, or 0 when neither reading works.
 */
export function readAvailableBytes(
  readFree = freemem,
  readAvailable = typeof process.availableMemory === 'function' ? () => process.availableMemory() : null,
) {
  const free = safe(readFree);
  const avail = readAvailable ? safe(readAvailable) : 0;
  return Math.max(free, avail);
}

function readCgroupFile(paths) {
  for (const path of paths) {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch {
      // not this cgroup version, or not Linux
    }
  }
  return null;
}

/**
 * The container memory limit in bytes (cgroup v2 memory.max, else v1
 * memory.limit_in_bytes), or 0 when unlimited or not containerised.
 * process.constrainedMemory() is used when it reports a limit.
 *
 * @returns {number} limit in bytes, or 0.
 */
export function readCgroupLimitBytes() {
  const constrained =
    typeof process.constrainedMemory === 'function' ? safe(() => process.constrainedMemory()) : 0;
  if (constrained > 0) return constrained;
  const raw = readCgroupFile(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']);
  if (raw === null || raw === 'max') return 0;
  const value = Number(raw);
  // cgroup v1 reports a huge sentinel when unlimited.
  return Number.isFinite(value) && value > 0 && value < 2 ** 50 ? value : 0;
}

/** Bytes the cgroup currently uses, or -1 when unknown. */
export function readCgroupUsedBytes() {
  const raw = readCgroupFile(['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']);
  const value = Number(raw);
  return raw !== null && Number.isFinite(value) && value >= 0 ? value : -1;
}
