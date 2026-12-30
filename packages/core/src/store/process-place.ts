/**
 * Where a process id means something: this computer, or this container on it (T16749).
 *
 * One project store can be used from a container or a virtual machine and from its host. A
 * process recorded on one side does not exist on the other, so its absence there proves nothing.
 *
 * @module store/process-place
 * @task T16749
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { boundedExecOptions, resolveStableDeviceIdPath } from '@cleocode/paths';
import { processHostKey } from './writer-lease.js';

/** The inode of the first pid namespace of every Linux kernel (`PROC_PID_INIT_INO`). */
const FIRST_PID_NAMESPACE = 'pid:[4026531836]';

/**
 * The identifier the operating system gives this computer. Never store or print it: hash it.
 *
 * @returns The identifier, or `undefined` when it cannot be read.
 */
export function rawMachineId(): string | undefined {
  try {
    const id =
      process.platform === 'darwin'
        ? execFileSync(
            '/usr/sbin/ioreg',
            ['-rd1', '-c', 'IOPlatformExpertDevice'],
            boundedExecOptions({
              encoding: 'utf8',
              timeout: 1000,
              stdio: ['ignore', 'pipe', 'ignore'],
            }),
          ).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1]
        : readFileSync(
            process.platform === 'linux' ? '/etc/machine-id' : resolveStableDeviceIdPath(),
            'utf8',
          ).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

let known: string | null | undefined;

/**
 * The place this process runs in, as a hash. A computer keeps its place across a restart, so a
 * process recorded before it is proven gone after it. Inside a container the boot and the pid
 * namespace name the place instead: an image may carry the machine id of another computer, and no
 * process of a container outlives it.
 *
 * Read once, and only when needed: on macOS it starts a program.
 *
 * @returns The place, or `null` when it cannot be told. Nothing is then judged by a process.
 */
export function processPlace(): string | null {
  if (known !== undefined) return known;
  // Null when `/proc` does not describe this process, as inside some sandboxes.
  const host = processHostKey();
  const contained =
    process.platform === 'linux' &&
    host !== null &&
    readlinkSync('/proc/self/ns/pid') !== FIRST_PID_NAMESPACE;
  const machine = host === null || contained ? undefined : rawMachineId();
  known = machine
    ? createHash('sha256').update(`cleo-process-place:${machine}`).digest('hex').slice(0, 16)
    : process.platform === 'linux'
      ? host
      : null;
  return known;
}
