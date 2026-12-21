/**
 * Non-file private key storage backends for the CLEO signing broker (T15383).
 *
 * Neither backend writes private key files into `.cleo/` or any directory
 * readable by agent processes:
 *
 * - {@link MemorySigningKeyStore}: holds 32-byte Ed25519 seeds strictly in
 *   broker-process private memory (zeroized on delete/clear). Ideal when the
 *   signing broker runs inside a long-lived `cleo serve` / orchestrator process.
 * - {@link OsKeychainKeyStore}: stores 32-byte Ed25519 seeds in the host OS
 *   keychain (macOS Keychain via `/usr/bin/security`, Linux Secret Service via
 *   `secret-tool`), with an injectable command runner for deterministic testing.
 *
 * @module core/identity/keychain-store
 * @task T15383
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/** Required byte length of an Ed25519 secret seed. */
export const ED25519_SEED_BYTES = 32;

/**
 * Backend contract for holding per-session Ed25519 secret seeds inside the
 * signing broker. Implementations MUST NOT expose private keys as
 * agent-readable files on disk.
 */
export interface SigningKeyStore {
  /** Human-readable backend kind (e.g. `'memory'` or `'os-keychain'`). */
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
 * broker process. Never touches the filesystem; zeroizes buffers on removal.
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
 *
 * Receives the executable, argument list, and optional stdin payload (used so
 * secrets are NEVER passed on the command line where `ps` could observe them).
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
  /** Platform override for tests (`'darwin'` | `'linux'`). Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Injectable command runner for deterministic testing without touching a live keychain. */
  readonly runner?: KeychainCommandRunner;
}

/** Safe identifier pattern for keychain service/account strings (prevents interactive command injection). */
const SAFE_KEYCHAIN_ID_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;

/**
 * Validate a keychain service or account identifier.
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
 * Probe whether an OS keychain backend is available on the current host.
 *
 * @param platformOverride - Optional platform override for tests.
 * @returns Backend descriptor (`'macos-keychain'`, `'linux-secret-service'`, or `'unsupported'`).
 * @task T15383
 */
export function detectOsKeychainSupport(platformOverride: NodeJS.Platform = process.platform): {
  readonly supported: boolean;
  readonly backend: 'macos-keychain' | 'linux-secret-service' | 'unsupported';
} {
  if (platformOverride === 'darwin') {
    return {
      supported: existsSync('/usr/bin/security'),
      backend: 'macos-keychain',
    };
  }
  if (platformOverride === 'linux') {
    const hasSecretTool =
      existsSync('/usr/bin/secret-tool') || existsSync('/usr/local/bin/secret-tool');
    return {
      supported: hasSecretTool,
      backend: 'linux-secret-service',
    };
  }
  return { supported: false, backend: 'unsupported' };
}

/**
 * OS-keychain-backed {@link SigningKeyStore} (macOS Keychain & Linux Secret Service).
 *
 * Stores Ed25519 seeds in the host keychain without writing any private key
 * file to `.cleo/` or `<cleoHome>/`. Secrets are passed over stdin (via
 * `/usr/bin/security -i` on macOS and `secret-tool store` on Linux) so private
 * key material never appears in process argument lists.
 *
 * @task T15383
 */
export class OsKeychainKeyStore implements SigningKeyStore {
  /** Backend discriminator. */
  readonly kind = 'os-keychain' as const;
  readonly #service: string;
  readonly #platform: NodeJS.Platform;
  readonly #runner: KeychainCommandRunner;
  readonly #trackedSessions = new Set<string>();

  /**
   * Create an OS keychain signing key store.
   *
   * @param options - Optional service namespace, platform, and runner overrides.
   */
  constructor(options: OsKeychainStoreOptions = {}) {
    const service = options.service ?? 'cleocode.signing-broker';
    assertSafeKeychainIdentifier('service', service);
    this.#service = service;
    this.#platform = options.platform ?? process.platform;
    this.#runner = options.runner ?? defaultKeychainRunner;
  }

  /** {@inheritDoc SigningKeyStore.putSeed} */
  async putSeed(sessionId: string, seed: Uint8Array): Promise<void> {
    assertSafeKeychainIdentifier('sessionId', sessionId);
    const copy = assertSeedBytes(seed);
    const hex = bytesToHex(copy);
    copy.fill(0);

    if (this.#platform === 'darwin') {
      // Interactive stdin mode keeps the secret out of argv / `ps`.
      const script = `add-generic-password -U -s "${this.#service}" -a "${sessionId}" -w "${hex}"\n`;
      const res = await this.#runner('/usr/bin/security', ['-i'], script);
      if (res.exitCode !== 0) {
        // @sync-invariant none:local-only OS keychain write is device-local secret storage
        throw new Error(
          `OS keychain put failed (macOS security exit ${res.exitCode}): ${res.stderr.trim()}`,
        );
      }
      this.#trackedSessions.add(sessionId);
      return;
    }

    if (this.#platform === 'linux') {
      const res = await this.#runner(
        'secret-tool',
        [
          'store',
          `--label=CLEO signing key (${sessionId})`,
          'service',
          this.#service,
          'account',
          sessionId,
        ],
        hex,
      );
      if (res.exitCode !== 0) {
        // @sync-invariant none:local-only OS keychain write is device-local secret storage
        throw new Error(
          `OS keychain put failed (secret-tool exit ${res.exitCode}): ${res.stderr.trim()}`,
        );
      }
      this.#trackedSessions.add(sessionId);
      return;
    }

    // @sync-invariant none:local-only OS keychain backend availability is device-local
    throw new Error(`OS keychain backend is unsupported on platform '${this.#platform}'`);
  }

  /** {@inheritDoc SigningKeyStore.getSeed} */
  async getSeed(sessionId: string): Promise<Uint8Array | null> {
    assertSafeKeychainIdentifier('sessionId', sessionId);

    if (this.#platform === 'darwin') {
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

    if (this.#platform === 'linux') {
      const res = await this.#runner('secret-tool', [
        'lookup',
        'service',
        this.#service,
        'account',
        sessionId,
      ]);
      if (res.exitCode !== 0) return null;
      return hexToSeedBytes(res.stdout);
    }

    // @sync-invariant none:local-only OS keychain backend availability is device-local
    throw new Error(`OS keychain backend is unsupported on platform '${this.#platform}'`);
  }

  /** {@inheritDoc SigningKeyStore.deleteSeed} */
  async deleteSeed(sessionId: string): Promise<void> {
    assertSafeKeychainIdentifier('sessionId', sessionId);
    this.#trackedSessions.delete(sessionId);

    if (this.#platform === 'darwin') {
      await this.#runner('/usr/bin/security', [
        'delete-generic-password',
        '-s',
        this.#service,
        '-a',
        sessionId,
      ]);
      return;
    }

    if (this.#platform === 'linux') {
      await this.#runner('secret-tool', ['clear', 'service', this.#service, 'account', sessionId]);
      return;
    }

    // @sync-invariant none:local-only OS keychain backend availability is device-local
    throw new Error(`OS keychain backend is unsupported on platform '${this.#platform}'`);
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
