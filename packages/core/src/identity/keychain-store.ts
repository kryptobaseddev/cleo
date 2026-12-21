/**
 * Private key storage backends for the CLEO signing broker (T15383).
 *
 * ## Security boundary (honest model)
 *
 * When multiple agent processes run as the **same OS user**, storing raw
 * Ed25519 seeds in a same-user file OR in a same-user OS keychain without a
 * dedicated per-binary ACL allows any worker process to read another agent's
 * private key directly (e.g. via `security find-generic-password` or
 * `secret-tool lookup`). Even macOS `-T <binary>` offers no isolation when the
 * trusted binary is a shared runtime like `node` or `bun` that workers also
 * execute.
 *
 * Therefore:
 * - {@link MemorySigningKeyStore} is the canonical backend: per-session keys
 *   are generated in broker RAM, never persisted to disk or to a same-user
 *   keychain, and zeroized immediately on revocation or broker shutdown.
 * - {@link OsKeychainKeyStore} refuses persistence by default
 *   (`E_SIGNING_KEYCHAIN_UNSUPPORTED`) on Linux (Secret Service has no
 *   per-binary ACL) and whenever no dedicated, non-interpreter broker binary
 *   path is configured on macOS. A separate OS user per agent remains the only
 *   hard isolation guarantee against OS-level process tracing.
 *
 * @module core/identity/keychain-store
 * @task T15383
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';

/** Required byte length of an Ed25519 secret seed. */
export const ED25519_SEED_BYTES = 32;

/**
 * Shared interpreters that workers also execute; binding a macOS keychain item
 * ACL (`-T`) to one of these provides ZERO isolation against same-user workers.
 */
const SHARED_RUNTIME_BASENAMES: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'bun',
  'deno',
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'python',
  'python3',
  'perl',
  'ruby',
  'security',
  'secret-tool',
]);

/**
 * Backend contract for holding per-session Ed25519 secret seeds inside the
 * signing broker. Implementations MUST NOT expose private keys as
 * agent-readable files or unisolated same-user keychain entries.
 */
export interface SigningKeyStore {
  /** Human-readable backend kind (`'memory'` or `'os-keychain'`). */
  readonly kind: 'memory' | 'os-keychain';
  /** Store a 32-byte Ed25519 seed for `sessionId`. */
  putSeed(sessionId: string, seed: Uint8Array): Promise<void>;
  /**
   * Retrieve a fresh copy of the 32-byte Ed25519 seed for `sessionId`, or
   * `null` if absent. Callers MUST zeroize the returned buffer after signing.
   */
  getSeed(sessionId: string): Promise<Uint8Array | null>;
  /** Delete and zeroize any stored seed for `sessionId`. */
  deleteSeed(sessionId: string): Promise<void>;
  /** Whether a seed is currently stored for `sessionId`. */
  hasSeed(sessionId: string): Promise<boolean>;
  /** Delete and zeroize all stored seeds. */
  clear(): Promise<void>;
}

/**
 * Typed error raised when OS keychain persistence cannot isolate private seeds
 * from same-user worker processes.
 *
 * @task T15383
 */
export class KeychainPersistenceUnsupportedError extends Error {
  /** Machine-readable error code. */
  readonly code = 'E_SIGNING_KEYCHAIN_UNSUPPORTED' as const;

  /**
   * @param message - Honest explanation and fix (use MemorySigningKeyStore or a dedicated signed broker binary / OS user).
   */
  constructor(message: string) {
    super(message);
    this.name = 'KeychainPersistenceUnsupportedError';
  }
}

/**
 * Validate and copy a 32-byte Ed25519 seed.
 *
 * @internal
 */
function assertSeedBytes(seed: Uint8Array): Uint8Array {
  if (seed.byteLength !== ED25519_SEED_BYTES) {
    // @sync-invariant none:input-shape Ed25519 seed length validation
    throw new TypeError(`Ed25519 seed must be ${ED25519_SEED_BYTES} bytes, got ${seed.byteLength}`);
  }
  return Uint8Array.from(seed);
}

/**
 * Encode bytes to lowercase hex.
 *
 * @internal
 */
function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Decode a 64-char hex string into 32 bytes, returning `null` if malformed.
 *
 * @internal
 */
function hexToSeedBytes(hex: string): Uint8Array | null {
  const trimmed = hex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  const out = new Uint8Array(ED25519_SEED_BYTES);
  for (let i = 0; i < ED25519_SEED_BYTES; i++) {
    out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * In-memory signing key store backed by a private `#seeds` Map inside the
 * broker process. Never touches the filesystem or any same-user keychain;
 * zeroizes buffers on removal and clear.
 *
 * @task T15383
 */
export class MemorySigningKeyStore implements SigningKeyStore {
  /** Backend discriminator. */
  readonly kind = 'memory' as const;
  readonly #seeds = new Map<string, Uint8Array>();

  /** {@inheritDoc SigningKeyStore.putSeed} */
  async putSeed(sessionId: string, seed: Uint8Array): Promise<void> {
    const existing = this.#seeds.get(sessionId);
    if (existing) existing.fill(0);
    this.#seeds.set(sessionId, assertSeedBytes(seed));
  }

  /** {@inheritDoc SigningKeyStore.getSeed} */
  async getSeed(sessionId: string): Promise<Uint8Array | null> {
    const stored = this.#seeds.get(sessionId);
    return stored ? Uint8Array.from(stored) : null;
  }

  /** {@inheritDoc SigningKeyStore.deleteSeed} */
  async deleteSeed(sessionId: string): Promise<void> {
    const stored = this.#seeds.get(sessionId);
    if (stored) {
      stored.fill(0);
      this.#seeds.delete(sessionId);
    }
  }

  /** {@inheritDoc SigningKeyStore.hasSeed} */
  async hasSeed(sessionId: string): Promise<boolean> {
    return this.#seeds.has(sessionId);
  }

  /** {@inheritDoc SigningKeyStore.clear} */
  async clear(): Promise<void> {
    for (const seed of this.#seeds.values()) {
      seed.fill(0);
    }
    this.#seeds.clear();
  }
}

/**
 * Result of executing an OS keychain CLI command.
 */
export interface KeychainCommandResult {
  /** Process exit status (`0` on success). */
  readonly exitCode: number;
  /** Standard output decoded as UTF-8. */
  readonly stdout: string;
  /** Standard error decoded as UTF-8. */
  readonly stderr: string;
}

/**
 * Injectable process runner for {@link OsKeychainKeyStore}.
 */
export type KeychainCommandRunner = (
  command: string,
  args: readonly string[],
  stdin?: string,
) => Promise<KeychainCommandResult>;

/**
 * Options for {@link OsKeychainKeyStore}.
 */
export interface OsKeychainStoreOptions {
  /**
   * Keychain service namespace (must match `^[A-Za-z0-9._:@/-]+$`).
   *
   * @defaultValue 'cleocode.signing-broker'
   */
  readonly service?: string;
  /**
   * Absolute path to a dedicated, code-signed broker binary that will be bound
   * as the sole macOS keychain item ACL (`-T <binary>`). Shared runtimes such
   * as `node`, `bun`, `sh`, or `python` are unconditionally refused because
   * same-user workers execute those same binaries.
   */
  readonly trustedBrokerBinaryPath?: string;
  /** Platform override for tests. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Injectable command runner for tests. */
  readonly runner?: KeychainCommandRunner;
}

/** Safe identifier pattern for keychain service/account strings. */
const SAFE_KEYCHAIN_ID_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;

/**
 * Validate a keychain service, account, or binary path string.
 *
 * @internal
 */
function assertSafeKeychainIdentifier(label: string, value: string): void {
  if (!SAFE_KEYCHAIN_ID_RE.test(value)) {
    // @sync-invariant none:input-shape keychain identifier validation
    throw new TypeError(`Invalid keychain ${label}: must match ${SAFE_KEYCHAIN_ID_RE.source}`);
  }
}

/**
 * Default process runner using `spawn` with `shell: false` and stdin piping.
 *
 * @internal
 */
function defaultKeychainRunner(
  command: string,
  args: readonly string[],
  stdin?: string,
): Promise<KeychainCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.once('error', (err) => reject(err));
    child.once('close', (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin, 'utf8');
    }
    child.stdin.end();
  });
}

/**
 * Probe whether binary-ACL-isolated OS keychain persistence is available on
 * this platform for the given broker binary path.
 *
 * Returns `supported: false` on Linux (Secret Service has no per-binary item
 * ACL), on Windows, and whenever `trustedBrokerBinaryPath` is omitted or names
 * a shared interpreter (`node`, `bun`, `sh`, etc.). When unsupported, callers
 * MUST keep private keys strictly in {@link MemorySigningKeyStore}.
 *
 * @param options - Optional platform and dedicated broker binary path.
 * @returns Support verdict with an honest reason.
 * @task T15383
 */
export function detectOsKeychainSupport(
  options: { readonly platform?: NodeJS.Platform; readonly trustedBrokerBinaryPath?: string } = {},
): {
  readonly supported: boolean;
  readonly backend: 'macos-keychain-binary-acl' | 'unsupported';
  readonly reason: string;
} {
  const plat = options.platform ?? process.platform;
  if (plat !== 'darwin') {
    return {
      supported: false,
      backend: 'unsupported',
      reason:
        `Platform '${plat}' does not enforce per-binary keychain item ACLs against same-user workers; ` +
        'private keys must remain strictly in broker memory (MemorySigningKeyStore) or under a dedicated OS user.',
    };
  }
  if (!existsSync('/usr/bin/security')) {
    return {
      supported: false,
      backend: 'unsupported',
      reason: '/usr/bin/security is unavailable; keep private keys in MemorySigningKeyStore.',
    };
  }
  const binary = options.trustedBrokerBinaryPath;
  if (!binary || !isAbsolute(binary)) {
    return {
      supported: false,
      backend: 'unsupported',
      reason:
        'No dedicated signed broker binary path was provided for macOS keychain item ACL (-T); ' +
        'persisting raw seeds without a broker-only ACL would let same-user workers read them via `security`. Keep keys in MemorySigningKeyStore.',
    };
  }
  const base = basename(binary).toLowerCase();
  if (SHARED_RUNTIME_BASENAMES.has(base)) {
    return {
      supported: false,
      backend: 'unsupported',
      reason:
        `Refusing macOS keychain ACL on shared runtime '${base}': every same-user worker runs '${base}' and could read the seed. ` +
        'Use MemorySigningKeyStore or a dedicated signed broker binary.',
    };
  }
  return {
    supported: true,
    backend: 'macos-keychain-binary-acl',
    reason: `macOS keychain item ACL restricted to dedicated broker binary ${binary}.`,
  };
}

/**
 * Restricted OS-keychain {@link SigningKeyStore} that ONLY persists seeds on
 * macOS when bound to a dedicated, non-interpreter broker binary ACL (`-T`).
 *
 * Refuses construction with {@link KeychainPersistenceUnsupportedError}
 * (`E_SIGNING_KEYCHAIN_UNSUPPORTED`) on Linux, Windows, or whenever no isolated
 * broker binary is configured — preventing raw seeds from ever being stored in
 * a same-user keychain readable by worker processes.
 *
 * @task T15383
 */
export class OsKeychainKeyStore implements SigningKeyStore {
  /** Backend discriminator. */
  readonly kind = 'os-keychain' as const;
  readonly #service: string;
  readonly #trustedBinary: string;
  readonly #runner: KeychainCommandRunner;
  readonly #trackedSessions = new Set<string>();

  /**
   * Create a binary-ACL-restricted macOS keychain store.
   *
   * @param options - Service namespace, required dedicated broker binary path, and optional runner.
   * @throws {@link KeychainPersistenceUnsupportedError} When per-binary ACL isolation is unavailable.
   */
  constructor(options: OsKeychainStoreOptions = {}) {
    const plat = options.platform ?? process.platform;
    const probe = detectOsKeychainSupport({
      platform: plat,
      trustedBrokerBinaryPath: options.trustedBrokerBinaryPath,
    });
    if (!probe.supported || !options.trustedBrokerBinaryPath) {
      // @sync-invariant none:local-only keychain ACL guard is device-local secret protection
      throw new KeychainPersistenceUnsupportedError(
        `E_SIGNING_KEYCHAIN_UNSUPPORTED: ${probe.reason}`,
      );
    }
    const service = options.service ?? 'cleocode.signing-broker';
    assertSafeKeychainIdentifier('service', service);
    assertSafeKeychainIdentifier('trustedBrokerBinaryPath', options.trustedBrokerBinaryPath);
    this.#service = service;
    this.#trustedBinary = options.trustedBrokerBinaryPath;
    this.#runner = options.runner ?? defaultKeychainRunner;
  }

  /** {@inheritDoc SigningKeyStore.putSeed} */
  async putSeed(sessionId: string, seed: Uint8Array): Promise<void> {
    assertSafeKeychainIdentifier('sessionId', sessionId);
    const copy = assertSeedBytes(seed);
    const hex = bytesToHex(copy);
    copy.fill(0);

    // `-T <trustedBinary>` restricts keychain item access solely to the
    // dedicated broker binary (never `-A`, never a shared interpreter).
    // Interactive stdin mode keeps the secret out of argv / `ps`.
    const script =
      `add-generic-password -U -s "${this.#service}" -a "${sessionId}" ` +
      `-T "${this.#trustedBinary}" -w "${hex}"\n`;
    const res = await this.#runner('/usr/bin/security', ['-i'], script);
    if (res.exitCode !== 0) {
      // @sync-invariant none:local-only OS keychain write is device-local secret storage
      throw new Error(
        `OS keychain put failed (macOS security exit ${res.exitCode}): ${res.stderr.trim()}`,
      );
    }
    this.#trackedSessions.add(sessionId);
  }

  /** {@inheritDoc SigningKeyStore.getSeed} */
  async getSeed(sessionId: string): Promise<Uint8Array | null> {
    assertSafeKeychainIdentifier('sessionId', sessionId);
    const res = await this.#runner('/usr/bin/security', [
      'find-generic-password',
      '-s',
      this.#service,
      '-a',
      sessionId,
      '-w',
    ]);
    if (res.exitCode !== 0) return null;
    return hexToSeedBytes(res.stdout);
  }

  /** {@inheritDoc SigningKeyStore.deleteSeed} */
  async deleteSeed(sessionId: string): Promise<void> {
    assertSafeKeychainIdentifier('sessionId', sessionId);
    this.#trackedSessions.delete(sessionId);
    await this.#runner('/usr/bin/security', [
      'delete-generic-password',
      '-s',
      this.#service,
      '-a',
      sessionId,
    ]);
  }

  /** {@inheritDoc SigningKeyStore.hasSeed} */
  async hasSeed(sessionId: string): Promise<boolean> {
    const seed = await this.getSeed(sessionId);
    if (seed === null) return false;
    seed.fill(0);
    return true;
  }

  /** {@inheritDoc SigningKeyStore.clear} */
  async clear(): Promise<void> {
    const ids = [...this.#trackedSessions];
    for (const id of ids) {
      await this.deleteSeed(id);
    }
  }
}
