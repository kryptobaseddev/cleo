/**
 * OS kernel peer-credential and process-tree resolution for Unix domain
 * sockets (T15383).
 *
 * Resolves the connecting process's exact OS `(pid, uid, pidStartTime)` and
 * walks its parent chain (`pid -> ppid -> ...`) verifying each hop's process
 * start time without requiring a committed native `.node` binary (arch gate 24):
 *
 * - **macOS (`darwin`)**: queries `lsof` on the accepted server fd for its
 *   kernel `DEVICE` pointer and matches the unique `n-><DEVICE>` peer endpoint,
 *   then reads `(ppid, lstart)` via `ps -o ppid=,lstart=` in `LC_ALL=C TZ=UTC`.
 * - **Linux (`linux`)**: reads `<proc>/self/fd/<fd>` for `serverInode`, checks
 *   `<proc>/net/unix` for `St=03` on `socketPath`, resolves the **exact 1-to-1**
 *   bidirectional `(serverInode <-> peerInode)` pairing from `ss -x -p -n`,
 *   verifies ownership of `socket:[<peerInode>]` in `<proc>/<pid>/fd/*`, and
 *   reads `Uid:` from `<proc>/<pid>/status` plus `(ppid, starttime)` from
 *   `<proc>/<pid>/stat` field 22. Never guesses from path-wide socket scans;
 *   fails closed (`null`) if exact pairing cannot be proven.
 *
 * Honest security boundary: on a single OS user account, a separate OS user
 * per agent remains the only hard isolation guarantee against OS-level process
 * tracing/debugging. Within one OS user, exact peer resolution and start-time-
 * verified ancestry prevent sibling/racing same-user spoofing and PID-reuse
 * inheritance.
 *
 * @module core/identity/peer-credentials
 * @task T15383
 */

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  ProcessNodeInfo,
  SocketPeerCredentials,
} from '@cleocode/contracts/signing-identity.js';
import { boundedExecOptions } from '@cleocode/paths';

const execFileAsync = promisify(execFile);

/** Stable POSIX locale/UTC env matching `@cleocode/worktree` `PS_STABLE_ENV`. */
const PS_STABLE_ENV = { LC_ALL: 'C', TZ: 'UTC' } as const;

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
 * Reader returning `(pid, ppid, startTime, uid?)` for one OS process, or
 * `null` if the process does not exist or cannot be inspected.
 */
export type ProcessTreeReader = (
  pid: number,
) => ProcessNodeInfo | null | Promise<ProcessNodeInfo | null>;

/**
 * Options for {@link resolveLinuxPeerCredentialsFromProc} (supports deterministic
 * stub `/proc` and stub `ss` testing without OS privileges).
 */
export interface LinuxPeerResolutionOptions {
  /** Root path of procfs (defaults to `'/proc'`). */
  readonly procRoot?: string;
  /** Optional stubbed `ss -x -p -n --no-header` output or executor. */
  readonly execSs?: () => Promise<string | null>;
}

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
 * Read the effective UID of a Linux process from `<procRoot>/<pid>/status`.
 *
 * @internal
 */
function readLinuxProcessUid(pid: number, procRoot = '/proc'): number | null {
  try {
    const status = readFileSync(join(procRoot, String(pid), 'status'), 'utf8');
    const match = /^Uid:\s+\d+\s+(\d+)/m.exec(status);
    if (!match?.[1]) return null;
    const uid = Number.parseInt(match[1], 10);
    return Number.isInteger(uid) && uid >= 0 ? uid : null;
  } catch {
    return null;
  }
}

/**
 * Read `(pid, ppid, startTime, uid)` for a Linux process from
 * `<procRoot>/<pid>/stat` (field 4 = `ppid`, field 22 = `starttime` in clock
 * ticks since boot) and `<procRoot>/<pid>/status`.
 *
 * Handles arbitrary `comm` filenames containing spaces or parentheses by
 * anchoring on the LAST `)` in `/proc/<pid>/stat`.
 *
 * @param pid - Positive OS process ID.
 * @param procRoot - Procfs root directory (defaults to `'/proc'`).
 * @returns Process node snapshot, or `null` if unreadable/malformed.
 * @task T15383
 */
export function readLinuxProcessNodeFromProc(
  pid: number,
  procRoot = '/proc',
): ProcessNodeInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8').trim();
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    // Fields after `)` start at field 3 (state = index 0):
    // field 4 (ppid) = index 1, field 22 (starttime) = index 19.
    const rest = stat
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    const ppidStr = rest[1];
    const startTimeStr = rest[19];
    if (!ppidStr || !startTimeStr || !/^\d+$/.test(ppidStr) || !/^\d+$/.test(startTimeStr)) {
      return null;
    }
    const ppid = Number.parseInt(ppidStr, 10);
    if (!Number.isInteger(ppid) || ppid < 0) return null;
    const uid = readLinuxProcessUid(pid, procRoot);
    return {
      pid,
      ppid,
      startTime: startTimeStr,
      ...(uid !== null ? { uid } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Read `(pid, ppid, startTime)` on macOS using `ps -o ppid=,lstart= -p <pid>`
 * with `LC_ALL=C TZ=UTC`.
 *
 * @internal
 */
async function readMacOsProcessNode(pid: number): Promise<ProcessNodeInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'ppid=,lstart=', '-p', String(pid)], {
      ...boundedExecOptions({
        timeout: 2_000,
        env: { ...process.env, ...PS_STABLE_ENV },
      }),
      encoding: 'utf8',
    });
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const match = /^(\d+)\s+(.+)$/.exec(trimmed);
    if (!match?.[1] || !match[2]) return null;
    const ppid = Number.parseInt(match[1], 10);
    const startTime = match[2].replace(/\s+/g, ' ').trim();
    if (!Number.isInteger(ppid) || ppid < 0 || !startTime) return null;
    return { pid, ppid, startTime };
  } catch {
    return null;
  }
}

/**
 * Read `(pid, ppid, startTime, uid?)` for one OS process on the current
 * platform. Returns `null` on Windows or when the process cannot be inspected.
 *
 * @param pid - Positive OS process ID.
 * @returns Process node snapshot, or `null`.
 * @task T15383
 */
export async function readProcessNodeInfo(pid: number): Promise<ProcessNodeInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    return readLinuxProcessNodeFromProc(pid);
  }
  if (process.platform === 'darwin') {
    return readMacOsProcessNode(pid);
  }
  return null;
}

/**
 * Read the canonical process start time for `pid` in the exact format used by
 * {@link SigningBroker} process-tree verification (`ps -o lstart=` in UTC on
 * macOS, `/proc/<pid>/stat` field 22 ticks on Linux).
 *
 * @param pid - Positive OS process ID.
 * @param reader - Optional custom process-tree reader (defaults to {@link readProcessNodeInfo}).
 * @returns Canonical start time string, or `null` if unavailable.
 * @task T15383
 */
export async function readProcessStartTimeForBroker(
  pid: number,
  reader: ProcessTreeReader = readProcessNodeInfo,
): Promise<string | null> {
  const node = await reader(pid);
  return node?.startTime ?? null;
}

/**
 * Determine whether `parentStart` is provably AFTER `childStart` (which is
 * impossible unless `ppid` was recycled by the OS after the child forked).
 *
 * Handles both Linux `/proc/<pid>/stat` monotonic integer ticks and macOS
 * `ps -o lstart=` UTC timestamps (with a 1-second tolerance for `lstart`
 * second-level granularity).
 *
 * @param parentStart - Parent process start time string.
 * @param childStart - Child process start time string.
 * @returns `true` if the parent provably started AFTER the child (PID reuse).
 * @task T15383
 */
export function isParentNewerThanChild(parentStart: string, childStart: string): boolean {
  if (/^\d+$/.test(parentStart) && /^\d+$/.test(childStart)) {
    return BigInt(parentStart) > BigInt(childStart);
  }
  const parentMs = Date.parse(`${parentStart} UTC`);
  const childMs = Date.parse(`${childStart} UTC`);
  if (!Number.isNaN(parentMs) && !Number.isNaN(childMs)) {
    return parentMs - childMs > 1_000;
  }
  return false;
}

/**
 * Resolve peer `(pid, uid, pidStartTime)` on macOS using `lsof` kernel socket
 * pointers (`n-><DEVICE>` exact 1-to-1 `unpcb` match).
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
        const node = await readMacOsProcessNode(currentPid);
        return {
          pid: currentPid,
          uid: currentUid,
          ...(node ? { pidStartTime: node.startTime } : {}),
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Check whether `<procRoot>/<pid>/fd/*` holds a symlink to `socket:[<inode>]`. @internal */
function processHoldsSocketInode(pid: number, inode: string, procRoot: string): boolean {
  let fds: string[];
  try {
    fds = readdirSync(join(procRoot, String(pid), 'fd'));
  } catch {
    return false;
  }
  const expected = `socket:[${inode}]`;
  for (const fdName of fds) {
    try {
      if (readlinkSync(join(procRoot, String(pid), 'fd', fdName)) === expected) {
        return true;
      }
    } catch {
      // fd closed mid-scan.
    }
  }
  return false;
}

/** Default `ss` executor for Linux `SOCK_DIAG_BY_FAMILY` (`UNIX_DIAG_PEER`). @internal */
async function defaultExecLinuxSs(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ss', ['-x', '-p', '-n', '--no-header'], {
      ...boundedExecOptions({ timeout: 3000 }),
      encoding: 'utf8',
    });
    return stdout;
  } catch {
    return null;
  }
}

/**
 * Resolve exact peer `(pid, uid, pidStartTime)` on Linux from procfs +
 * `ss -x -p -n` bidirectional `(serverInode <-> peerInode)` pairing.
 *
 * Never guesses from path-wide `/proc/net/unix` scans: if the exact connected
 * peer inode cannot be proven and matched to a unique PID in
 * `<procRoot>/<pid>/fd/*`, returns `null` (fail closed).
 *
 * @param fd - Accepted server-side Unix socket fd.
 * @param socketPath - Listening Unix socket path.
 * @param options - Optional procfs root and `ss` executor (for stubbed tests).
 * @returns Verified peer credentials, or `null` when exact pairing is unproven.
 * @task T15383
 */
export async function resolveLinuxPeerCredentialsFromProc(
  fd: number,
  socketPath: string,
  options: LinuxPeerResolutionOptions = {},
): Promise<SocketPeerCredentials | null> {
  const procRoot = options.procRoot ?? '/proc';
  const execSs = options.execSs ?? defaultExecLinuxSs;

  let serverInode: string | null = null;
  try {
    const link = readlinkSync(join(procRoot, 'self', 'fd', String(fd)));
    const match = /^socket:\[(\d+)\]$/.exec(link);
    serverInode = match?.[1] ?? null;
  } catch {
    return null;
  }
  if (!serverInode) return null;

  // Verify `serverInode` is genuinely a connected (`St === '03'`) socket bound
  // to `socketPath` in `<procRoot>/net/unix`.
  let serverRowVerified = false;
  try {
    const unixTable = readFileSync(join(procRoot, 'net', 'unix'), 'utf8');
    for (const line of unixTable.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      // Columns: Num RefCount Protocol Flags Type St Inode [Path]
      const state = parts[5];
      const inode = parts[6];
      const path = parts[7];
      if (inode === serverInode && state === '03' && path === socketPath) {
        serverRowVerified = true;
        break;
      }
    }
  } catch {
    return null;
  }
  if (!serverRowVerified) return null;

  // Resolve the EXACT 1-to-1 bidirectional `(serverInode <-> peerInode)` pair
  // from kernel netlink `ss -x -p -n`. Never guess from path-wide candidates.
  const ssOut = await execSs();
  if (!ssOut) return null;

  const rows = ssOut.split('\n').filter((line) => line.trim().length > 0);
  let peerInode: string | null = null;
  for (const row of rows) {
    // Columns: Netid State Recv-Q Send-Q LocalAddress Port PeerAddress Port [Process]
    const cols = row.trim().split(/\s+/);
    const localPort = cols[5];
    const peerPort = cols[7];
    if (
      localPort === serverInode &&
      peerPort &&
      /^\d+$/.test(peerPort) &&
      peerPort !== serverInode
    ) {
      peerInode = peerPort;
      break;
    }
  }
  if (!peerInode) return null;

  // Confirm the reciprocal row pairs `peerInode` back to `serverInode`.
  let peerRow: string | null = null;
  for (const row of rows) {
    const cols = row.trim().split(/\s+/);
    if (cols[5] === peerInode && cols[7] === serverInode) {
      peerRow = row;
      break;
    }
  }
  if (!peerRow) return null;

  // Verify owner PID against `<procRoot>/<pid>/fd/*` holding `socket:[<peerInode>]`.
  let verifiedPid: number | null = null;
  const pidMatch = /pid=(\d+)/.exec(peerRow);
  if (pidMatch?.[1]) {
    const candidatePid = Number.parseInt(pidMatch[1], 10);
    if (
      Number.isInteger(candidatePid) &&
      candidatePid > 0 &&
      processHoldsSocketInode(candidatePid, peerInode, procRoot)
    ) {
      verifiedPid = candidatePid;
    }
  }

  // If `ss` omitted `users:(...)` (e.g. restricted format), scan `<procRoot>/<pid>/fd`
  // strictly for the EXACT `peerInode` — refuse if 0 or >1 PIDs match.
  if (verifiedPid === null) {
    const owners: number[] = [];
    try {
      for (const entry of readdirSync(procRoot)) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number.parseInt(entry, 10);
        if (processHoldsSocketInode(pid, peerInode, procRoot)) {
          owners.push(pid);
        }
      }
    } catch {
      return null;
    }
    if (owners.length !== 1) return null;
    verifiedPid = owners[0]!;
  }

  const node = readLinuxProcessNodeFromProc(verifiedPid, procRoot);
  if (!node || node.uid === undefined) return null;
  return {
    pid: verifiedPid,
    uid: node.uid,
    pidStartTime: node.startTime,
  };
}

/**
 * Resolve the OS kernel peer `(pid, uid, pidStartTime)` of an accepted Unix
 * domain socket.
 *
 * Returns `null` when exact peer credentials cannot be verified (callers MUST
 * fail closed on `null`).
 *
 * @param socket - Accepted server-side Unix domain socket.
 * @param socketPath - Listening Unix socket path.
 * @returns OS peer `{ pid, uid, pidStartTime }`, or `null` if unverifiable.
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
    return resolveLinuxPeerCredentialsFromProc(fd, socketPath);
  }
  return null;
}
