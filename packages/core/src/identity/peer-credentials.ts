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
 *   and reads exact microsecond `(pbi_ppid, pbi_uid, pbi_start_tvsec,
 *   pbi_start_tvusec)` via kernel `proc_pidinfo(PROC_PIDTBSDINFO)` (never 1s
 *   `ps lstart`, zero tolerance; fails closed if unavailable).
 * - **Linux (`linux`)**: reads `<proc>/self/fd/<fd>` for `serverInode`, checks
 *   `<proc>/net/unix` (space-safe) for `St=03` on `socketPath`, resolves the
 *   **exact 1-to-1** bidirectional `(serverInode <-> peerInode)` pairing from
 *   `ss -x -p -n` (space-safe), verifies ownership of `socket:[<peerInode>]`
 *   in `<proc>/<pid>/fd/*`, and reads `Uid:` from `<proc>/<pid>/status` plus
 *   monotonic `(ppid, starttime)` from `<proc>/<pid>/stat` field 22. Never
 *   guesses from path-wide socket scans; fails closed (`null`) if exact
 *   pairing cannot be proven.
 *
 * Honest security boundary: on a single OS user account, a separate OS user
 * per agent remains the only hard isolation guarantee against OS-level process
 * tracing/debugging. Within one OS user, exact peer resolution and microsecond
 * / monotonic start-time verification on every hop prevent sibling/racing
 * same-user spoofing and PID-reuse inheritance.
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

/**
 * macOS kernel `proc_pidinfo(PROC_PIDTBSDINFO=3)` reader returning exact
 * microsecond `(pid, ppid, uid, pbi_start_tvsec, pbi_start_tvusec)`.
 * Never falls back to 1-second `ps lstart`; exits non-zero (fail closed) if
 * `proc_pidinfo` fails.
 *
 * `struct proc_bsdinfo` layout on macOS (arm64 & x86_64, 136 bytes):
 * 12×uint32 (`pbi_flags..rfu_1`), `pbi_comm[16]`, `pbi_name[32]`,
 * 5×uint32 (`pbi_nfiles..e_tpgid`), int32 (`pbi_nice`),
 * uint64 (`pbi_start_tvsec`), uint64 (`pbi_start_tvusec`).
 */
const MACOS_PROC_BSDINFO_PY = [
  'import ctypes, json, struct, sys',
  'pid = int(sys.argv[1])',
  'lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
  'buf = ctypes.create_string_buffer(256)',
  'n = lib.proc_pidinfo(pid, 3, 0, buf, 136)',
  'if n < 136: sys.exit(2)',
  'f = struct.unpack_from("<12I16s32s5IiQQ", buf, 0)',
  'print(json.dumps({"pid": f[3], "ppid": f[4], "uid": f[5], "tvsec": f[20], "tvusec": f[21]}))',
].join('\n');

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
 * `<procRoot>/<pid>/stat` (field 4 = `ppid`, field 22 = monotonic `starttime`
 * in kernel clock ticks since boot) and `<procRoot>/<pid>/status`.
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
 * Format macOS `proc_pidinfo(PROC_PIDTBSDINFO)` microsecond start time as a
 * canonical `<tvsec>.<tvusec(6 digits)>` string.
 *
 * @param tvsec - Whole seconds from `pbi_start_tvsec`.
 * @param tvusec - Microseconds `[0, 999999]` from `pbi_start_tvusec`.
 * @returns Canonical microsecond start time string.
 * @task T15383
 */
export function formatMicrosecondStartTime(tvsec: number, tvusec: number): string {
  return `${tvsec}.${String(tvusec).padStart(6, '0')}`;
}

/**
 * Read exact microsecond `(pid, ppid, startTime, uid)` on macOS using kernel
 * `proc_pidinfo(PROC_PIDTBSDINFO)`. Fails closed (`null`) if unavailable —
 * never falls back to 1-second `ps -o lstart=`.
 *
 * @internal
 */
async function readMacOsProcessNode(pid: number): Promise<ProcessNodeInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const { stdout } = await execFileAsync('python3', ['-c', MACOS_PROC_BSDINFO_PY, String(pid)], {
      ...boundedExecOptions({ timeout: 2_000 }),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim()) as {
      pid?: number;
      ppid?: number;
      uid?: number;
      tvsec?: number;
      tvusec?: number;
    };
    if (
      parsed.pid !== pid ||
      typeof parsed.ppid !== 'number' ||
      !Number.isInteger(parsed.ppid) ||
      parsed.ppid < 0 ||
      typeof parsed.tvsec !== 'number' ||
      !Number.isInteger(parsed.tvsec) ||
      parsed.tvsec < 0 ||
      typeof parsed.tvusec !== 'number' ||
      !Number.isInteger(parsed.tvusec) ||
      parsed.tvusec < 0 ||
      parsed.tvusec >= 1_000_000
    ) {
      return null;
    }
    return {
      pid,
      ppid: parsed.ppid,
      startTime: formatMicrosecondStartTime(parsed.tvsec, parsed.tvusec),
      ...(typeof parsed.uid === 'number' && Number.isInteger(parsed.uid) && parsed.uid >= 0
        ? { uid: parsed.uid }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Read `(pid, ppid, startTime, uid?)` for one OS process on the current
 * platform. Returns `null` on Windows or when kernel process metadata cannot
 * be inspected (fail closed).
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
 * {@link SigningBroker} process-tree verification (exact microsecond
 * `pbi_start_tvsec.pbi_start_tvusec` from `PROC_PIDTBSDINFO` on macOS, or
 * monotonic `/proc/<pid>/stat` field 22 ticks on Linux).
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

/** Parse a canonical start-time string into an exact integer comparable via `BigInt`. @internal */
function parseExactStartTimeBigInt(
  value: string,
): { kind: 'ticks' | 'micros'; value: bigint } | null {
  if (/^\d+$/.test(value)) {
    return { kind: 'ticks', value: BigInt(value) };
  }
  const microMatch = /^(\d+)\.(\d{6})$/.exec(value);
  if (microMatch?.[1] && microMatch[2]) {
    return {
      kind: 'micros',
      value: BigInt(microMatch[1]) * 1_000_000n + BigInt(microMatch[2]),
    };
  }
  return null;
}

/**
 * Determine whether `parentStart` is strictly AFTER `childStart` (which proves
 * `ppid` was recycled by the OS after the child forked), with ZERO tolerance.
 *
 * Accepts ONLY exact kernel integers:
 * - Linux monotonic `/proc/<pid>/stat` field 22 ticks (`/^\d+$/`)
 * - macOS microsecond `PROC_PIDTBSDINFO` (`<tvsec>.<tvusec(6)>`)
 *
 * Any unparseable or mixed-format start time fails closed (returns `true`).
 *
 * @param parentStart - Parent process start time string.
 * @param childStart - Child process start time string.
 * @returns `true` if parent is newer than child OR start times cannot be compared strictly.
 * @task T15383
 */
export function isParentNewerThanChild(parentStart: string, childStart: string): boolean {
  const p = parseExactStartTimeBigInt(parentStart);
  const c = parseExactStartTimeBigInt(childStart);
  if (!p || !c || p.kind !== c.kind) {
    // Fail closed on non-monotonic / low-resolution / unparseable timestamps.
    return true;
  }
  return p.value > c.value;
}

/**
 * Resolve peer `(pid, uid, pidStartTime)` on macOS using `lsof` kernel socket
 * pointers (`n-><DEVICE>` exact 1-to-1 `unpcb` match) + kernel
 * `proc_pidinfo(PROC_PIDTBSDINFO)` microsecond start time.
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
        if (!node) return null;
        return {
          pid: currentPid,
          uid: currentUid,
          pidStartTime: node.startTime,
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
 * Parse a single `ss -x -p -n --no-header` row without breaking when
 * `socketPath` contains spaces.
 *
 * Row shape:
 * `<Netid> <State> <Recv-Q> <Send-Q> <LocalAddr> <LocalPort> <PeerAddr> <PeerPort> [users:(...)]`
 *
 * @internal
 */
function parseSsUnixRow(
  row: string,
  socketPath: string,
): { readonly localPort: string; readonly peerPort: string; readonly users: string } | null {
  const usersIdx = row.indexOf(' users:(');
  const body = (usersIdx === -1 ? row : row.slice(0, usersIdx)).trim();
  const users = usersIdx === -1 ? '' : row.slice(usersIdx + 1).trim();

  const headerMatch = /^\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(body);
  if (!headerMatch?.[1]) return null;
  const rest = headerMatch[1].trim();

  const peerPortMatch = /^(.*)\s+(\d+|\*)$/.exec(rest);
  if (!peerPortMatch?.[1] || !peerPortMatch[2]) return null;
  const beforePeerPort = peerPortMatch[1].trimEnd();
  const peerPort = peerPortMatch[2];

  let localPort: string | null = null;
  if (
    beforePeerPort.endsWith(socketPath) &&
    beforePeerPort.length > socketPath.length &&
    /\s/.test(beforePeerPort[beforePeerPort.length - socketPath.length - 1] ?? '')
  ) {
    const beforePeerAddr = beforePeerPort
      .slice(0, beforePeerPort.length - socketPath.length)
      .trimEnd();
    const lpMatch = /(\d+|\*)$/.exec(beforePeerAddr);
    localPort = lpMatch?.[1] ?? null;
  } else if (
    beforePeerPort.startsWith(socketPath) &&
    beforePeerPort.length > socketPath.length &&
    /\s/.test(beforePeerPort[socketPath.length] ?? '')
  ) {
    const afterLocalAddr = beforePeerPort.slice(socketPath.length).trimStart();
    const lpMatch = /^(\d+|\*)\s+/.exec(afterLocalAddr);
    localPort = lpMatch?.[1] ?? null;
  } else {
    const fallbackMatch = /^\S+\s+(\d+|\*)\s+\S+$/.exec(beforePeerPort);
    localPort = fallbackMatch?.[1] ?? null;
  }

  if (!localPort) return null;
  return { localPort, peerPort, users };
}

/**
 * Resolve exact peer `(pid, uid, pidStartTime)` on Linux from procfs +
 * `ss -x -p -n` bidirectional `(serverInode <-> peerInode)` pairing.
 *
 * Handles socket paths containing spaces in both `/proc/net/unix` and `ss`.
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
  // to `socketPath` in `<procRoot>/net/unix` (space-safe path capture).
  let serverRowVerified = false;
  try {
    const unixTable = readFileSync(join(procRoot, 'net', 'unix'), 'utf8');
    for (const line of unixTable.split('\n').slice(1)) {
      const m = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
      if (!m) continue;
      const state = m[1];
      const inode = m[2];
      const path = (m[3] ?? '').trim();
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
  // from kernel netlink `ss -x -p -n` (space-safe). Never guess.
  const ssOut = await execSs();
  if (!ssOut) return null;

  const parsedRows = ssOut
    .split('\n')
    .map((line) => parseSsUnixRow(line, socketPath))
    .filter((r): r is NonNullable<typeof r> => r !== null);

  let peerInode: string | null = null;
  for (const row of parsedRows) {
    if (
      row.localPort === serverInode &&
      /^\d+$/.test(row.peerPort) &&
      row.peerPort !== serverInode
    ) {
      peerInode = row.peerPort;
      break;
    }
  }
  if (!peerInode) return null;

  // Confirm the reciprocal row pairs `peerInode` back to `serverInode`.
  const peerRow = parsedRows.find(
    (row) => row.localPort === peerInode && row.peerPort === serverInode,
  );
  if (!peerRow) return null;

  // Verify owner PID against `<procRoot>/<pid>/fd/*` holding `socket:[<peerInode>]`.
  let verifiedPid: number | null = null;
  const pidMatch = /pid=(\d+)/.exec(peerRow.users);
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

  // If `ss` omitted `users:(...)`, scan `<procRoot>/<pid>/fd` strictly for the
  // EXACT `peerInode` — refuse if 0 or >1 PIDs match.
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
