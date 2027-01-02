/**
 * `@cleocode/runtime/gateway/mcp` — the MCP transport adapter.
 *
 * A thin Model Context Protocol adapter over the unified gateway. It serves
 * MCP JSON-RPC over stdio and maps every `tools/call` onto a
 * `source: 'mcp'` gateway request routed through an injected
 * {@link GatewayHandler} (built with `createGatewayHandler`). `tools/list` is
 * generated from the OPERATIONS registry behind the default-deny `mcpExposed`
 * flag, so the exposed tool SET is identical to the historical standalone
 * `@cleocode/mcp-adapter` — no behavior change.
 *
 * Mirrors the `@cleocode/runtime/daemon` subpath pattern: this is a transport
 * adapter OWNED by the runtime layer, consuming the gateway contract from
 * `@cleocode/contracts/gateway` and the dispatcher core from
 * `@cleocode/runtime/gateway`. It carries NO `@cleocode/cleo` dependency.
 *
 * @packageDocumentation
 * @module @cleocode/runtime/gateway/mcp
 *
 * @task T11448
 * @epic T11254
 * @saga T11243
 */

export {
  CLEO_RPC_BATCH_PARAMS,
  CLEO_RPC_CALLER_BOUND_PARAMS,
  CLEO_RPC_ERROR_MESSAGE,
  CLEO_RPC_FORBIDDEN_EVIDENCE_KINDS,
  CLEO_RPC_IDEMPOTENCY_TTL_MS,
  CLEO_RPC_KEY_SOURCE_UNAVAILABLE,
  CLEO_RPC_MAX_BATCH_ENTRIES,
  CLEO_RPC_MAX_CACHE_ENTRIES,
  CLEO_RPC_REMOTE_DENIED_PARAMS,
  CLEO_RPC_REMOTE_OPERATIONS,
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
  CLEO_RPC_VERSION,
  CLEO_SCOPE_READ,
  CLEO_SCOPE_WRITE,
  type CleoRpcAsk,
  type CleoRpcAuth,
  type CleoRpcCaller,
  type CleoRpcConfirmClaims,
  type CleoRpcError,
  type CleoRpcErrorRecord,
  type CleoRpcGrantClaims,
  type CleoRpcHandler,
  type CleoRpcHandlerOptions,
  CleoRpcKeySourceUnavailableError,
  type CleoRpcMutationGrant,
  type CleoRpcOk,
  type CleoRpcRefusal,
  type CleoRpcRefused,
  type CleoRpcRequest,
  type CleoRpcResponse,
  type CleoRpcResponseTooLarge,
  type CleoRpcSenderKeyIdsSource,
  type ConfirmTicketVerifier,
  cleoRpcArgsSha256,
  createCleoRpcHandler,
  isCleoRpcKeySourceUnavailable,
  type MutationGrantVerifier,
  type ParseResult as CleoRpcParseResult,
  parseCleoRpcRequest,
} from './cleo-rpc.js';
export {
  type AgentMbxCoreRpcMailboxOptions,
  type AgentMbxRpcCoreMailbox,
  type AgentMbxRpcInboxItem,
  type AgentMbxRpcMessageRow,
  type AgentMbxSignerOrgCheck,
  type AgentMbxVerifiedSigner,
  createAgentMbxCoreRpcMailbox,
  verifiedCloudSigner,
  verifiedCloudSignerKeyId,
} from './cleo-rpc-agentmbx.js';
export {
  CLEO_RPC_LISTENER_DEFAULT_BATCH,
  CLEO_RPC_LISTENER_DEFAULT_CONCURRENCY,
  CLEO_RPC_LISTENER_DEFAULT_POLL_MS,
  CLEO_RPC_LISTENER_MAX_AGE_MS,
  CLEO_RPC_LISTENER_MAX_BACKOFF_MS,
  CLEO_RPC_LISTENER_MAX_BODY_BYTES,
  CLEO_RPC_LISTENER_MAX_CONCURRENCY,
  CLEO_RPC_LISTENER_MAX_WRITE_AGE_MS,
  CLEO_RPC_NEXUS_SENDER,
  CLEO_RPC_ORG_SLUG,
  CLEO_RPC_SUBJECT_PREFIX,
  type CleoRpcHostListener,
  type CleoRpcHostListenerOptions,
  type CleoRpcInboxHeader,
  type CleoRpcListenerLogRecord,
  type CleoRpcListenerMailbox,
  type CleoRpcListenerStats,
  CleoRpcMailboxPausedError,
  type CleoRpcMessageOutcome,
  type CleoRpcOpenedMail,
  type CleoRpcReplyInput,
  type CleoRpcSessionResolver,
  type CleoRpcSessionResolverOptions,
  cleoRpcCallerKey,
  cleoRpcNexusSenderFor,
  cleoRpcSessionId,
  createCleoRpcSessionResolver,
  describeListenerError,
  isCleoRpcRequestHeader,
  isTaskV1RequestHeader,
  startCleoRpcHostListener,
} from './cleo-rpc-listener.js';
export {
  type AgentMbxRelayModule,
  createNexusHostGrantSource,
  createRelayDirectRpcMailbox,
  type NexusHostGrant,
  NexusHostGrantError,
  type NexusHostGrantSourceOptions,
  type RelayDirectClient,
  type RelayDirectKeyPair,
  type RelayDirectRpcMailboxOptions,
} from './cleo-rpc-relay-direct.js';
export {
  allocateCleoRpcSession,
  type CleoRpcSessionAllocationStore,
} from './cleo-rpc-session-allocation.js';
export {
  agentMbxKeyFingerprint,
  CLEO_RPC_CONFIRM_TYP,
  CLEO_RPC_GRANT_TYP,
  createNexusCleoRpcVerifiers,
  NEXUS_JWKS_DEFAULT_MAX_STALE_MS,
  NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS,
  NEXUS_JWKS_DEFAULT_TTL_MS,
  NEXUS_JWKS_MAX_BODY_BYTES,
  NEXUS_JWS_DEFAULT_SKEW_SECONDS,
  NEXUS_KEY_ANY_ORG,
  NEXUS_RELAY_KEYS_PATH,
  type NexusBodyReader,
  type NexusCleoRpcTyp,
  type NexusCleoRpcVerifierOptions,
  type NexusCleoRpcVerifiers,
  type NexusFetch,
  type NexusFetchResponse,
  type NexusJwksErrorRecord,
  type NexusJwsRejection,
  type NexusJwsResult,
  type NexusKeyOrgBinding,
  type NexusRelayJwk,
  nexusKeyBoundToOrg,
  nexusRelaySenderKeyIds,
  nexusSignerFingerprint,
  parseNexusRelayKeyBindings,
  parseNexusRelayKeySet,
  readNexusBodyCapped,
} from './nexus-jwks.js';
export {
  createNexusOrgSenderPolicy,
  type NexusOrgKeySource,
  type NexusOrgSenderPolicy,
} from './nexus-org-sender.js';
export {
  callTool,
  type McpServerOptions,
  startMcpServer,
} from './server.js';
export {
  type AgentMbxTaskModule,
  createTaskV1RpcAdapter,
  isTaskV1ProjectionSuppressed,
  projectTaskV1Result,
  type TaskV1Codec,
  TaskV1PendingError,
  type TaskV1ReplayStore,
  type TaskV1RpcAdapter,
  type TaskV1RpcAdapterOptions,
  type TaskV1RpcInput,
  type TaskV1RpcReply,
  taskV1CodecFrom,
  withoutTaskV1Projection,
} from './task-v1.js';
export {
  configureLocalTaskV1Projection,
  createTaskV1ProjectionEmitter,
  createTaskV1ResultReporter,
  emitLocalTaskV1Projection,
  type TaskV1ProjectionEmitterOptions,
  type TaskV1ResultReporterOptions,
} from './task-v1-emitter.js';
export {
  type GatewayOperationKey,
  MCP_TOOL_PREFIX,
  operationToToolName,
  toolNameToOperationKey,
} from './tool-naming.js';
export {
  buildToolsList,
  exposedOperations,
  operationToMcpTool,
  stdioOperations,
} from './tools-list.js';
export type { McpContent, McpInputProperty, McpTool, McpToolResult } from './types.js';
