/**
 * RAM-only private key storage backend for the CLEO signing broker (T15383).
 *
 * Kept separate from `./keychain-store.js` so runtime paths that reach
 * `signing-broker.ts` (including non-interactive credential reads like
 * `NexusDeviceStore.list()`, T13321) never statically or dynamically import any
 * OS keychain binding.
 *
 * @module core/identity/memory-key-store
 * @task T15383
 */

/** Required byte length of an Ed25519 secret seed. */
export const ED25519_SEED_BYTES = 32;

/**
 * Backend contract for holding per-session Ed25519 secret seeds inside the
 * signing broker. Implementations MUST NOT expose private keys as
 * agent-readable files or unisolated same-user OS stores.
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
 * In-memory signing key store backed by a private `#seeds` Map inside the
 * broker process. Never touches the filesystem or any OS store; zeroizes
 * buffers on removal and clear.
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
