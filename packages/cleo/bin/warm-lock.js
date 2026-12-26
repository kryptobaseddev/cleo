import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';

/** Serialize a short warm-daemon critical section without waiting for a peer.
 * Publish a nonempty directory atomically. A stale observer can only unlink
 * the exact dead owner's marker, never a successor's, even after a pause.
 * @param {string} path
 * @returns {(() => void) | null} Release function, or null on contention.
 */
export function warmGuard(path) {
  const guard = path + '.guard';
  const owner = process.pid + '-' + randomUUID();
  const pending = guard + '.' + owner;
  try {
    const [previous] = existsSync(guard) ? readdirSync(guard) : [];
    if (previous) {
      const pid = Number(previous.split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      try {
        process.kill(pid, 0);
        return null;
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ESRCH') return null;
      }
      rmSync(join(guard, previous), { force: true });
    }
    mkdirSync(pending, { mode: 0o700 });
    writeFileSync(join(pending, owner), '');
    renameSync(pending, guard);
  } catch (err) {
    rmSync(pending, { recursive: true, force: true });
    if (
      ['EEXIST', 'ENOTEMPTY', 'ENOENT'].includes(
        /** @type {NodeJS.ErrnoException} */ (err).code ?? '',
      )
    )
      return null;
    throw err;
  }
  return () => {
    unlinkSync(join(guard, owner));
    try {
      rmdirSync(guard);
    } catch {
      // A successor can already have replaced the empty directory.
    }
  };
}

/**
 * Whether a live daemon answers on the socket path. Only a missing or refused
 * socket is safe to replace. Other probe failures propagate.
 *
 * @param {string} socketPath - Socket to probe.
 * @returns {Promise<boolean>} Whether the socket accepted the connection.
 */
export function socketIsLive(socketPath) {
  return new Promise((resolve, reject) => {
    const probe = createConnection(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}
