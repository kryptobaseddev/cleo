/**
 * `@cleocode/core/identity` — per-agent signing identities, signing broker,
 * OS peer-credential verification, and key-file permission enforcement (T947 · T15383).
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
  type KeyFilePermissionErrorCode,
  type KeyPermissionCheckResult,
  type KeyPermissionOptions,
  REQUIRED_KEY_DIR_MODE,
  REQUIRED_KEY_FILE_MODE,
  readVerifiedKeyFile,
  readVerifiedKeyFileSync,
  verifyKeyFilePermissions,
  verifyKeyFilePermissionsSync,
} from './key-permissions.js';
export {
  detectOsKeychainSupport,
  ED25519_SEED_BYTES,
  type KeychainCommandResult,
  type KeychainCommandRunner,
  KeychainPersistenceUnsupportedError,
  MemorySigningKeyStore,
  OsKeychainKeyStore,
  type OsKeychainStoreOptions,
  type SigningKeyStore,
} from './keychain-store.js';
export {
  resolveSocketPeerCredentials,
  type SocketPeerCredentialsResolver,
} from './peer-credentials.js';
export {
  mergeSanitizedChildSigningEnv,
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
  resetResolvedBrokerClients,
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
