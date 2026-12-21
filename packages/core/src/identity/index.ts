/**
 * `@cleocode/core/identity` — per-agent signing identities, signing broker,
 * OS keychain store, and key-file permission enforcement (T947 · T15383).
 *
 * Canonical entry point for:
 * - Per-session Ed25519 signing via {@link SigningBroker},
 *   {@link startSigningBrokerServer}, and {@link SigningBrokerClient}.
 * - Non-file private key storage ({@link MemorySigningKeyStore} and
 *   {@link OsKeychainKeyStore}).
 * - Spawn-time per-session signing provisioning
 *   ({@link provisionSpawnSigningIdentity}, {@link sanitizeChildSigningEnv}).
 * - Audit attribution and separation-of-duties checks
 *   ({@link attributeSignatureWithRegistry}, {@link areDistinctSigningIdentities}).
 * - Strict `0o600` load-time verification for remaining key files
 *   ({@link verifyKeyFilePermissions}, {@link verifyKeyFilePermissionsSync}).
 * - Legacy project-key helpers ({@link getCleoIdentity}, {@link readCleoIdentity},
 *   {@link signAuditLine}, {@link verifyAuditLine}).
 *
 * @task T947
 * @task T15383
 * @adr ADR-054 (draft)
 */

export {
  AgentIdentity,
  type AuditSignature,
  type CleoIdentityFile,
  getCleoIdentity,
  getCleoIdentityPath,
  type LoadCleoIdentityOptions,
  readCleoIdentity,
  signAuditLine,
  verifyAuditLine,
} from './cleo-identity.js';
export {
  KeyFilePermissionError,
  type KeyPermissionCheckResult,
  type KeyPermissionOptions,
  REQUIRED_KEY_DIR_MODE,
  REQUIRED_KEY_FILE_MODE,
  verifyKeyFilePermissions,
  verifyKeyFilePermissionsSync,
} from './key-permissions.js';
export {
  detectOsKeychainSupport,
  ED25519_SEED_BYTES,
  type KeychainCommandResult,
  type KeychainCommandRunner,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
  type OsKeychainStoreOptions,
  type SigningKeyStore,
} from './keychain-store.js';
export {
  type ProvisionedSpawnSigningEnv,
  type ProvisionSpawnSigningInput,
  provisionSpawnSigningIdentity,
  sanitizeChildSigningEnv,
  signPayloadForBoundSession,
} from './session-signing.js';
export {
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  canonicalSessionSigningPayload,
  createPublicIdentityLookup,
  createSigningBroker,
  defaultSigningBrokerSocketPath,
  resolveBrokerClientFromEnv,
  SigningBroker,
  SigningBrokerClient,
  type SigningBrokerClientOptions,
  SigningBrokerError,
  type SigningBrokerOptions,
  type SigningBrokerServerHandle,
  type SigningBrokerServerOptions,
  type SignPayloadOptions,
  startSigningBrokerServer,
} from './signing-broker.js';
