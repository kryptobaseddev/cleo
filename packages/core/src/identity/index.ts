/**
 * `@cleocode/core/identity` — per-agent signing identities, process-tree
 * signing broker, OS peer-credential verification, and key-file permission
 * enforcement (T947 · T15383).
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
  isParentNewerThanChild,
  type LinuxPeerResolutionOptions,
  type ProcessTreeReader,
  readLinuxProcessNodeFromProc,
  readProcessNodeInfo,
  readProcessStartTimeForBroker,
  resolveLinuxPeerCredentialsFromProc,
  resolveSocketPeerCredentials,
  type SocketPeerCredentialsResolver,
} from './peer-credentials.js';
export {
  mergeSanitizedChildSigningEnv,
  type RegisteredSpawnSigningRoot,
  type RegisterSpawnSigningRootInput,
  registerSpawnSigningRoot,
  sanitizeChildSigningEnv,
  signPayloadForBoundSession,
} from './session-signing.js';
export {
  type AllocatePrivateBrokerSocketDirOptions,
  allocatePrivateBrokerSocketDir,
  areDistinctSigningIdentities,
  attributeSignatureWithRegistry,
  canonicalSessionSigningPayload,
  createPublicIdentityLookup,
  createSigningBroker,
  defaultSigningBrokerSocketPath,
  getInProcessSigningBroker,
  resetResolvedBrokerClients,
  resolveBrokerClientFromEnv,
  runDetachedSigningBrokerMain,
  SigningBroker,
  SigningBrokerClient,
  type SigningBrokerClientOptions,
  SigningBrokerError,
  type SigningBrokerOptions,
  type SigningBrokerServerHandle,
  type SigningBrokerServerOptions,
  type SignPayloadOptions,
  type StartSigningBrokerServerOptions,
  setInProcessSigningBroker,
  spawnDetachedSigningBroker,
  startSigningBrokerServer,
  verifyPrivateSocketDirSync,
  verifySessionSignatureEnvelope,
} from './signing-broker.js';
