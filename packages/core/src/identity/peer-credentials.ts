/**
 * OS kernel peer-credential resolution for Unix domain sockets (T15383).
 *
 * Resolves the connecting process's real OS `(pid, uid)` on an accepted Unix
 * domain socket without requiring a committed native `.node` binary (arch gate
 * 24):
 *
 * - **macOS (`darwin`)**: queries `lsof` on the accepted server fd to read its
 *   kernel socket `DEVICE` pointer, then finds the peer endpoint `n-><DEVICE>`
 *   for the current user, returning the kernel-reported `(pid, uid)`.
 * - **Linux (`linux`)**: reads `/proc/self/fd/<fd>` for the socket inode and
 *   resolves the connected peer via `ss -x -p -n` (falling back to scanning
 *   `/proc/<pid>/fd` + `/proc/net/unix`) and `/proc/<pid>/status` (`Uid:`).
 *
 * Honest security boundary: on a shared OS user account, a separate OS user
 * per agent is the only hard guarantee against OS-level tracing/debugging.
 * Within one OS user, binding each exchanged signing token to the peer's OS
 * `(pid, uid)` prevents a different worker process from reusing a stolen or
 * leaked session token.
 *
 * @module core/identity/peer-credentials
 * @task T15383
 */

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { promisify } from 'node:util';
import type { SocketPeerCredentials } from '@cleocode/contracts/signing-identity.js';
import { boundedExecOptions } from '@cleocode/paths';

const execFileAsync = promisify(execFile);

/** Socket with Node's internal libuv stream handle fd exposed on POSIX. */
interface SocketWithHandle extends Socket {
  readonly _handle?: { readonly fd?: number };
}

/**
 * Async resolver for OS peer credentials on an accepted Unix domain socket.
 */
export type SocketPeerCredentialsResolver = (
  socket: Socket,
  socketPath: string,
) => Promise<SocketPeerCredentials | null>;

/**
 * Extract the underlying numeric POSIX file descriptor of an accepted
 * `net.Socket`, or `null` when unavailable.
 *
 * @internal
 */
function socketFd(socket: Socket): number | null {
  const fd = (socket as SocketWithHandle)._handle?.fd;
  return typeof fd === 'number' && Number.isInteger(fd) && fd >= 0 ? fd : null;
}

/**
 * Resolve peer `(pid, uid)` on macOS using `lsof` kernel socket pointers.
 *
 * @internal
 */
async function resolveMacOsPeerCredentials(fd: number): Promise<SocketPeerCredentials | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;

  try {
    const { stdout: selfOut } = await execFileAsync(
      'lsof',
      ['-n', '-P', '-a', '-p', String(process.pid), '-d', String(fd)],
      { ...boundedExecOptions({ timeout: 3000 }), encoding: 'utf8' },
    );
    const lines = selfOut.trim().split('\n');
    if (lines.length < 2) return null;
    const devMatch = /(0x[0-9a-f]+)/i.exec(lines[1] ?? '');
    if (!devMatch?.[1]) return null;
    const serverDev = devMatch[1].toLowerCase();

    const { stdout: peerOut } = await execFileAsync(
      'lsof',
      ['-n', '-P', '-U', '-a', '-u', String(uid), '-F', 'pufn'],
      { ...boundedExecOptions({ timeout: 4000 }), encoding: 'utf8' },
    );

    let currentPid: number | null = null;
    let currentUid: number | null = null;
    for (const line of peerOut.split('\n')) {
      if (line.startsWith('p')) {
        const parsed = Number.parseInt(line.slice(1), 10);
        currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      } else if (line.startsWith('u')) {
        const parsed = Number.parseInt(line.slice(1), 10);
        currentUid = Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
      } else if (
        line.startsWith('n->') &&
        line.toLowerCase().includes(serverDev) &&
        currentPid !== null &&
        currentUid !== null
      ) {
        return { pid: currentPid, uid: currentUid };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Read the effective UID of a Linux process from `/proc/<pid>/status`.
 *
 * @internal
 */
function readLinuxProcessUid(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^Uid:\s+\d+\s+(\d+)/m.exec(status);
    if (!match?.[1]) return null;
    const uid = Number.parseInt(match[1], 10);
    return Number.isInteger(uid) && uid >= 0 ? uid : null;
  } catch {
    return null;
  }
}

/**
 * Resolve peer `(pid, uid)` on Linux via `/proc/self/fd/<fd>` + `ss -x -p -n`
 * (with a pure `/proc` fallback when `ss` is absent).
 *
 * @internal
 */
async function resolveLinuxPeerCredentials(
  fd: number,
  socketPath: string,
): Promise<SocketPeerCredentials | null> {
  let serverInode: string | null = null;
  try {
    const link = readlinkSync(`/proc/self/fd/${fd}`);
    const match = /^socket:\[(\d+)\]$/.exec(link);
    serverInode = match?.[1] ?? null;
  } catch {
    return null;
  }
  if (!serverInode) return null;

  // Primary: `ss -x -p -n` prints both the server socket inode and peer inode
  // alongside `users:(("node",pid=12345,fd=20))`.
  try {
    const { stdout } = await execFileAsync('ss', ['-x', '-p', '-n', '--no-header'], {
      ...boundedExecOptions({ timeout: 3000 }),
      encoding: 'utf8',
    });
    const rows = stdout.split('\n').filter((line) => line.trim().length > 0);
    let peerInode: string | null = null;
    for (const row of rows) {
      // Columns: Netid State Recv-Q Send-Q LocalAddress Port PeerAddress Port Process
      const cols = row.trim().split(/\s+/);
      const localPort = cols[5];
      const peerPort = cols[7];
      if (localPort === serverInode && peerPort && /^\d+$/.test(peerPort)) {
        peerInode = peerPort;
        break;
      }
    }
    if (peerInode) {
      for (const row of rows) {
        const cols = row.trim().split(/\s+/);
        if (cols[5] === peerInode) {
          const pidMatch = /pid=(\d+)/.exec(row);
          if (pidMatch?.[1]) {
            const pid = Number.parseInt(pidMatch[1], 10);
            const uid = readLinuxProcessUid(pid);
            if (uid !== null) return { pid, uid };
          }
        }
      }
    }
  } catch {
    // Fall through to pure `/proc` lookup below.
  }

  // Fallback: match the connected peer socket inode via `/proc/<pid>/fd` for
  // processes owned by the current user holding a socket connected to our path.
  const myUid = process.getuid?.();
  if (myUid === undefined) return null;
  try {
    const unixTable = readFileSync('/proc/net/unix', 'utf8');
    const candidateInodes = new Set<string>();
    for (const line of unixTable.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      const inode = parts[6];
      const path = parts[7];
      if (inode && inode !== serverInode && path === socketPath) {
        candidateInodes.add(inode);
      }
    }
    if (candidateInodes.size === 0) return null;
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number.parseInt(entry, 10);
      const uid = readLinuxProcessUid(pid);
      if (uid !== myUid) continue;
      let fds: string[];
      try {
        fds = readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue;
      }
      for (const childFd of fds) {
        try {
          const target = readlinkSync(`/proc/${pid}/fd/${childFd}`);
          const m = /^socket:\[(\d+)\]$/.exec(target);
          if (m?.[1] && candidateInodes.has(m[1])) {
            return { pid, uid };
          }
        } catch {
          // fd closed mid-scan.
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Resolve the OS kernel peer `(pid, uid)` of an accepted Unix domain socket.
 *
 * Returns `null` when peer credentials cannot be verified (callers MUST fail
 * closed on `null` when peer credential enforcement is enabled).
 *
 * @param socket - Accepted server-side Unix domain socket.
 * @param socketPath - Listening Unix socket path.
 * @returns OS peer `{ pid, uid }`, or `null` if unverifiable.
 * @task T15383
 */
export async function resolveSocketPeerCredentials(
  socket: Socket,
  socketPath: string,
): Promise<SocketPeerCredentials | null> {
  const fd = socketFd(socket);
  if (fd === null) return null;

  if (process.platform === 'darwin') {
    return resolveMacOsPeerCredentials(fd);
  }
  if (process.platform === 'linux') {
    return resolveLinuxPeerCredentials(fd, socketPath);
  }
  return null;
}
