/**
 * LLM operations contract types for the CLEO LLM abstraction layer.
 *
 * These are the wire-format types for the new `cleoLlmCall()` API surface
 * ported from PSYCHE's llm/ layer. They live in contracts so that packages
 * outside core can reference them without importing the full SDK.
 *
 * @task T1399 (T1386-W13)
 * @epic T1386
 */

import type { CredentialReentry } from '../credential-transfer.js';
import type { BuiltinProviderId, ProviderId } from '../llm/provider-id.js';
import type { SealedCredential } from '../llm/sealed-credential.js';
import type { SystemOfUseKind, SystemOfUsePickerEntry } from '../llm/system-of-use.js';

/**
 * @deprecated since Phase 4 (ADR-072). Use {@link ProviderId} from
 * `@cleocode/contracts/llm/provider-id.js` for new code. This alias remains
 * for one release cycle to ease migration of legacy callers, then is removed.
 *
 * The alias resolves to {@link BuiltinProviderId} — a superset of the previous
 * closed literal union (`'anthropic' | 'openai' | 'gemini' | 'moonshot'`).
 * All existing consumers that pattern-match on the previous four values continue
 * to compile without changes.
 *
 * @see ADR-072 §Type lock-in — ModelTransport deprecation cycle
 */
export type ModelTransport = Extract<ProviderId, BuiltinProviderId>;

/** Cache policy mode for prompt prefix caching. */
export type PromptCachePolicyMode = 'gemini_cached_content';

/** Prompt caching policy descriptor. */
export interface PromptCachePolicy {
  /** Cache mode — only 'gemini_cached_content' currently supported. */
  mode: PromptCachePolicyMode;
  /** TTL in seconds for the cached content (default: 300). */
  ttlSeconds?: number;
  /** Key version for cache invalidation. */
  keyVersion?: string;
}

/** Model configuration for a single provider. */
export interface ModelConfig {
  /** Provider SDK transport. */
  transport: ModelTransport;
  /** Full model identifier string (e.g. 'claude-sonnet-4-6', 'gpt-4o', 'gemini-pro'). */
  model: string;
  /** Override API key (uses env defaults if null). */
  apiKey?: string | null;
  /** Override base URL for proxy providers. */
  baseUrl?: string | null;
  /** Sampling temperature. */
  temperature?: number | null;
  top_p?: number | null;
  top_k?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  seed?: number | null;
  /** OpenAI reasoning effort level. */
  thinkingEffort?: string | null;
  /** Anthropic extended thinking budget tokens. */
  thinkingBudgetTokens?: number | null;
  /** Provider-specific passthrough params. */
  providerParams?: Record<string, unknown> | null;
  /** Override max output tokens (null = use per-call maxTokens). */
  maxOutputTokens?: number | null;
  /** Stop sequences. */
  stopSequences?: string[] | null;
  /** Prompt caching policy. */
  cachePolicy?: PromptCachePolicy | null;
  /** Fallback model config used on final retry attempt. */
  fallback?: Omit<ModelConfig, 'fallback'> | null;
  /**
   * Extra HTTP headers to attach to the provider client (merged into the SDK's
   * `defaultHeaders`). Populated from `authHeaders(cred)` when a credential is
   * resolved with `authType: 'oauth'` so the provider client uses the
   * `Authorization: Bearer …` scheme instead of `x-api-key`.
   *
   * @task T-LLM-CRED-CENTRALIZATION Phase 1
   */
  extraHeaders?: Record<string, string> | null;
}

/** Parameters for a single LLM call. */
export interface LLMCallParams {
  modelConfig: ModelConfig;
  prompt: string;
  maxTokens: number;
  /** Optional pre-built message list (overrides prompt string). */
  messages?: Array<Record<string, unknown>> | null;
  temperature?: number | null;
  stopSeqs?: string[] | null;
  jsonMode?: boolean;
  reasoningEffort?: string | null;
  verbosity?: 'low' | 'medium' | 'high' | null;
  thinkingBudgetTokens?: number | null;
  enableRetry?: boolean;
  retryAttempts?: number;
  stream?: boolean;
  streamFinalOnly?: boolean;
  tools?: Array<Record<string, unknown>> | null;
  toolChoice?: string | Record<string, unknown> | null;
  maxToolIterations?: number;
  maxInputTokens?: number | null;
  traceName?: string | null;
  trackName?: string | null;
}

/** Tool call parameters from the LLM. */
export interface ToolCallParams {
  id: string;
  name: string;
  input: Record<string, unknown>;
  thoughtSignature?: string | null;
}

/** Tool execution result to feed back to the LLM. */
export interface ToolResult {
  toolId: string;
  toolName: string;
  result: unknown;
  isError?: boolean;
}

/** Result of a completed LLM call. */
export interface LLMCallResult<T = string> {
  content: T;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  finishReasons: string[];
  toolCallsMade: ToolCallParams[];
  iterations: number;
  thinkingContent: string | null;
  thinkingBlocks: Array<Record<string, unknown>>;
  reasoningDetails: Array<Record<string, unknown>>;
}

// ============================================================================
// Credential resolution wire types (T-LLM-CRED-CENTRALIZATION Phase 1/2)
//
// These mirror the runtime types declared in `@cleocode/core/llm/credentials.ts`
// but live here so packages outside `core` (CLI, harness, studio) can speak
// the same wire vocabulary without taking a dependency on core internals.
// The runtime module re-exports compatible aliases so existing imports keep
// working.
// ============================================================================

/**
 * Which credential-resolution tier produced a {@link CredentialResultWire}.
 *
 * Mirrors `CredentialSource` in `@cleocode/core/llm/credentials.ts`. The set is
 * append-only; new tiers (e.g. `aws-sdk`, `gcp-sdk` in Phase 3) extend this
 * union.
 *
 * @task T-LLM-CRED-CENTRALIZATION Phase 1
 * @task T9255
 */
export type CredentialSourceWire =
  | 'explicit'
  | 'env'
  | 'cred-file'
  | 'claude-creds'
  | 'global-config'
  | 'project-config'
  /** Keyless local inference daemon detected at runtime (T12082). */
  | 'local-daemon';

/**
 * Authentication scheme used when sending the credential to the provider.
 *
 * - `api_key` — provider-issued long-lived key sent as `x-api-key` (Anthropic)
 *   or `Authorization: Bearer …` (OpenAI, Gemini, Moonshot).
 * - `oauth` — short-lived OAuth bearer token sent as `Authorization: Bearer …`
 *   with the matching beta header.
 *
 * @task T-LLM-CRED-CENTRALIZATION Phase 1
 * @task T9255
 */
export type AuthTypeWire = 'api_key' | 'oauth';

/**
 * Resolved credential as returned by `resolveCredentials()` /
 * `resolveLLMForRole()`. Mirrors `CredentialResult` in core. Compatible by
 * structural typing.
 *
 * @task T-LLM-CRED-CENTRALIZATION Phase 1
 * @task T9255
 */
export interface CredentialResultWire {
  /** Provider transport this credential is for. */
  provider: ModelTransport;
  /** API key or OAuth bearer token. `null` only when no credential was found. */
  apiKey: string | null;
  /** Which tier produced this credential. `undefined` when `apiKey` is `null`. */
  source: CredentialSourceWire | undefined;
  /** Scheme used to present the credential to the provider. */
  authType: AuthTypeWire;
  /** The only endpoint this credential may be sent to, when it was stored with one (T16929). */
  baseUrl?: string | null;
}

/**
 * Non-secret credential metadata — the E10 (T11753) redacted view of a resolved
 * credential that {@link ResolvedLLM} carries inline.
 *
 * This is {@link CredentialResultWire} with the secret-bearing `apiKey` field
 * **structurally removed**. The resolver returns this metadata so consumers can
 * branch on `authType` / `source` / `provider` (e.g. choose OAuth-vs-api_key
 * header style, surface `cleo llm whoami` diagnostics) WITHOUT any plaintext
 * crossing the resolver boundary. The plaintext is reachable ONLY via
 * {@link ResolvedLLM.sealedCredential}'s `fetch()` at the wire.
 *
 * @task T11753
 * @epic T11746
 */
export interface CredentialMetadataWire {
  /** Provider transport this credential is for. */
  provider: ModelTransport;
  /**
   * Which tier produced this credential. `undefined` only when no credential
   * was resolved (in which case both this and {@link ResolvedLLM.sealedCredential}
   * are `null`).
   */
  source: CredentialSourceWire | undefined;
  /** Scheme used to present the credential to the provider. */
  authType: AuthTypeWire;
  /**
   * Custom API endpoint this credential targets, when it has one.
   *
   * NOT a secret — an endpoint URL — so it belongs on the metadata wire rather
   * than behind the sealed handle. It is load-bearing: without it a consumer
   * building a transport cannot learn that a credential points at a local or
   * proxied endpoint, and silently falls back to the vendor's public API.
   *
   * T12081: `role-executor` set `baseUrl` from `deriveApiWire(provider)` — the
   * provider DEFAULT — because this field did not exist. An Ollama credential
   * carrying `http://localhost:11434/v1` was rewritten to `api.openai.com` and
   * rejected 401; the same held for LM Studio, vLLM, OpenRouter and Azure.
   * Every custom-endpoint credential resolved correctly, then called the wrong
   * host.
   */
  baseUrl?: string | null;
}

// ============================================================================
// Role-based LLM resolution wire types (T9255 — Phase 2 T-llm-1)
// ============================================================================

/**
 * Which configuration tier produced a {@link ResolvedLLM}.
 *
 * Resolution chain order:
 *   1. `role`                — `config.llm.roles[role]` (explicit override)
 *   2. `profile`             — `config.llm.profiles[roles[role].profile]`
 *   3. `system`              — `config.llm.systems[systemKey]` (granular override)
 *   4. `default`             — `config.llm.default` (canonical default)
 *   5. `default-profile`     — `config.llm.profiles[config.llm.defaultProfile]`
 *   6. `registered-default`  — `registerSystemOfUse()` default (below user config)
 *   7. `implicit-fallback`   — hard-coded fallback inside the resolver
 *
 * Useful for `cleo llm whoami` diagnostics.
 *
 * @task T9306
 * @task T11617 (`profile`, `default-profile`)
 * @task T11748 (`system`)
 * @task T11751 (`registered-default`)
 */
export type ResolutionSource =
  | 'role'
  | 'profile'
  | 'system'
  | 'default'
  | 'default-profile'
  | 'registered-default'
  | 'cross-provider'
  | 'implicit-fallback';

/**
 * Result envelope returned by `resolveLLMForRole(role)`.
 *
 * Carries the fully-wired SDK client plus the {@link CredentialResultWire}
 * so raw-fetch callers (sleep-consolidation, observer-reflector, hygiene-scan)
 * can call `authHeaders(credential)` themselves when bypassing the SDK
 * client (e.g. to call the Anthropic Messages REST API directly).
 *
 * `client` is `null` only when `credential.apiKey` is also `null` — in which
 * case the caller MUST fall back to its graceful-degradation path
 * (`return null` / skip / log warn).
 *
 * `client` is typed as `unknown` here because the concrete SDK classes
 * (Anthropic, OpenAI, GoogleGenerativeAI) are not referenced from contracts
 * to preserve its zero-dependency footprint. Consumers MUST narrow via the
 * typed helpers in `@cleocode/core/llm/role-resolver` (e.g.
 * `resolveAnthropicForRole`) rather than casting with `as unknown as X`.
 *
 * @task T9255
 */
export interface ResolvedLLM {
  /** LLM provider transport that was resolved. */
  provider: ModelTransport;
  /** Full model identifier. */
  model: string;
  /**
   * Fully-wired SDK client constructed via `clientForModelConfig`. `null`
   * when no credential is available. Typed as `unknown` — consumers MUST
   * narrow via a provider-specific helper (e.g. `resolveAnthropicForRole`
   * in `@cleocode/core/llm/role-resolver`), NEVER via an `as unknown as X`
   * cast.
   */
  client: unknown;
  /**
   * Resolved credential **metadata** — provider / source / authType only.
   * `null` when no tier produced a credential (in which case
   * {@link sealedCredential} is also `null`). Callers MUST handle this case.
   *
   * E10 (T11753): the secret-bearing `apiKey` field has been **removed** — this
   * is now a {@link CredentialMetadataWire}, NOT the old
   * {@link CredentialResultWire}. The plaintext token never rides on this
   * envelope; obtain it ONLY via {@link sealedCredential}'s `fetch()` at the
   * wire. Branch on `authType` / `source` here for header-style / diagnostics.
   */
  credential: CredentialMetadataWire | null;
  /**
   * Sealed credential handle — the E10 on-demand-decrypt credential surface
   * (T11752 · T11753 · T11746). `null` when no tier produced a credential
   * (paired with `credential === null`); non-null exactly when a usable
   * credential was resolved.
   *
   * The plaintext token is materialized ONLY by calling
   * {@link SealedCredential.fetch} at the wire (`transportForProvider` /
   * `session-factory.ts`) or daemon worker-injection — never returned up this
   * envelope. This is the canonical credential surface; the old inline
   * `credential.apiKey` plaintext is gone.
   *
   * @task T11752
   * @task T11753
   */
  sealedCredential: SealedCredential | null;
  /** Which config path produced this resolution. */
  source: ResolutionSource;
  /** When `roles[role].credentialLabel` was set, the label that was used. */
  credentialLabel?: string;
}

/**
 * Options accepted by `resolveLLMForRole()`.
 *
 * @task T9255
 */
export interface ResolveLLMForRoleOptions {
  /**
   * Absolute path to the project root. Forwarded to `loadConfig()` and to
   * `resolveCredentials({ projectRoot })` for tier-5 project-config lookup.
   * Defaults to `process.cwd()`.
   */
  projectRoot?: string;
  /**
   * Optional encoded system-of-use key (e.g. `'sentient'`, `'tool:web-search'`)
   * that activates the `llm.systems[key]` override tier in the resolution chain
   * (E9 · T11748).
   *
   * When set, `llm.systems[systemKey]` is consulted AFTER any explicit
   * role/argument override but BEFORE the global `llm.defaultProfile`. Threaded
   * down by `resolveLLMForSystem`; direct role callers leave it unset and the
   * system tier is skipped — preserving role-resolution behaviour unchanged.
   *
   * @task T11748
   */
  systemKey?: string;
  /**
   * Optional named profile (a key of `llm.profiles`) that pins this resolution
   * to a specific provider/model/credential, winning over the role tier
   * (T11759 · M4).
   *
   * When set and the profile resolves, it is the HIGHEST-priority tier of
   * {@link selectProviderModel} — above `roles[role]` and the `systems[key]`
   * override — so an explicit caller pin (e.g. a `.cantbook` stage's
   * `profile:`) cannot be silently overridden by background role config. When
   * the named profile is absent or structurally incomplete, resolution falls
   * through to the normal chain unchanged. Direct role callers leave it unset.
   *
   * @task T11759
   */
  profileOverride?: string;
  /**
   * Providers to skip during this resolution (T12082).
   *
   * Set by the caller after a provider has already failed for this call, so
   * the retry lands somewhere else. Applies to EVERY tier including config
   * pins: a pinned provider that just returned a terminal error is not a
   * better answer for having been pinned.
   *
   * Empty/absent leaves resolution completely unchanged.
   *
   * @task T12082
   */
  excludeProviders?: readonly string[];
}

// ============================================================================
// `cleo llm` CLI / dispatch operation contracts (T9258 — Phase 2 T-llm-4)
//
// Wire types backing the `cleo llm` CLI subcommands and the `llm` dispatch
// domain. Provider-redacted views of `StoredCredential` (defined in
// `@cleocode/core/llm/credentials-store`) plus the dispatch param/result
// shapes for add / list / remove / use / profile / test / whoami.
//
// Tokens are NEVER returned in raw form by these envelopes — `tokenPreview`
// surfaces only the last 4 characters so the wire vocabulary is safe for
// JSON output, logs, and remote dispatch consumers.
// ============================================================================

/**
 * Storage-level authentication scheme as persisted in the credentials store.
 *
 * Wider than the wire-level {@link AuthTypeWire}: includes `'aws_sdk'` for
 * Bedrock / Vertex entries where the AWS SDK supplies the credential
 * out-of-band. The runtime resolver narrows `'aws_sdk' → 'api_key'` for
 * wire-level use until Phase 3 widens {@link AuthTypeWire}.
 *
 * Mirrors `StoredAuthType` in `@cleocode/core/llm/credentials-store`.
 *
 * @task T9258
 */
export type StoredAuthTypeWire = 'api_key' | 'oauth' | 'aws_sdk';

/**
 * Strategy used by the credentials-store picker.
 *
 * Mirrors `CredentialsStoreStrategy` in
 * `@cleocode/core/llm/credentials-store`. Held here so callers outside
 * `core` can render UI without taking a dependency on the storage module.
 *
 * @task T9258
 */
export type CredentialsStoreStrategyWire = 'priorityWithFallback' | 'roundRobin' | 'priorityOnly';

/**
 * Token-redacted view of a single stored credential.
 *
 * `tokenPreview` is the last 4 characters of `accessToken` prefixed by
 * `'…'` (e.g. `'…aB7q'`). The full token is NEVER returned by any
 * `cleo llm` operation — callers that need the live token must resolve it
 * through `resolveLLMForRole()`.
 *
 * @task T9258
 */
export interface LlmStoredCredentialView {
  /** LLM transport this credential is for. */
  provider: ModelTransport;
  /** Human-readable identifier, unique within `provider`. */
  label: string;
  /** Storage-level auth scheme. */
  authType: StoredAuthTypeWire;
  /** Redacted token preview — last 4 chars, prefixed by `'…'`. */
  tokenPreview: string;
  /** Whether the entry carried a non-empty refresh token. */
  hasRefreshToken: boolean;
  /** Unix epoch ms; `null` means "never expires". */
  expiresAt: number | null;
  /** Lower wins. */
  priority: number;
  /** Free-form provenance label (`claude-code`, `cli-input`, etc.). */
  source: string | undefined;
  /** Optional override for provider base URL. */
  baseUrl: string | null;
  /** When `true`, the picker skips this entry. */
  disabled: boolean;
}

/**
 * Parameters for `llm.add` (mutate).
 *
 * Mirrors the `cleo llm add <provider> --api-key <k>` CLI surface. When
 * `authType` is omitted, the dispatcher auto-detects from the token
 * prefix: tokens beginning with `sk-ant-oat-` are stored as `'oauth'`,
 * everything else as `'api_key'`.
 *
 * @task T9258
 */
export interface LlmAddParams {
  /** Target provider transport. */
  provider: ModelTransport;
  /** API key or OAuth bearer token to persist. */
  apiKey: string;
  /** Human-readable label, unique within `provider`. Defaults to `'default'`. */
  label?: string;
  /** Optional override for the provider base URL. */
  baseUrl?: string;
  /** Optional explicit auth type override (skips prefix auto-detect). */
  authType?: StoredAuthTypeWire;
  /** Optional priority override (lower wins). */
  priority?: number;
}

/**
 * Result envelope for `llm.add`.
 *
 * @task T9258
 */
export interface LlmAddResult {
  /** Token-redacted view of the newly stored entry. */
  credential: LlmStoredCredentialView;
  /** Detected auth type (`'oauth'` for `sk-ant-oat-*`, else `'api_key'`). */
  detectedAuthType: StoredAuthTypeWire;
}

/**
 * Parameters for `llm.list` (query).
 *
 * @task T9258
 */
export interface LlmListParams {
  /** Optional provider filter — when set, only entries for that provider. */
  provider?: ModelTransport;
}

/**
 * Result envelope for `llm.list`.
 *
 * @task T9258
 */
export interface LlmListResult {
  /** Token-redacted credentials, in store order (priority asc). */
  credentials: LlmStoredCredentialView[];
  /** Stored keys that cannot be opened on this computer, with the reason and no secret (T16928). */
  unreadable: CredentialReentry[];
}

/**
 * Parameters for `llm.remove` (mutate).
 *
 * @task T9258
 */
export interface LlmRemoveParams {
  /** Target provider transport. */
  provider: ModelTransport;
  /** Label of the credential to remove. */
  label: string;
}

/**
 * Result envelope for `llm.remove`.
 *
 * @task T9258
 */
export interface LlmRemoveResult {
  /** `true` when a matching entry was deleted. */
  removed: boolean;
  /** Echo of the targeted `(provider, label)` pair. */
  provider: ModelTransport;
  /** Echo of the targeted label. */
  label: string;
}

/**
 * Parameters for `llm.use` (mutate) — set `llm.default.{provider,model}`.
 *
 * @task T9258
 */
export interface LlmUseParams {
  /** Provider transport to mark as the default. */
  provider: ModelTransport;
  /** Optional default model identifier. When omitted, `default.model` is left untouched. */
  model?: string;
}

/**
 * Result envelope for `llm.use`.
 *
 * @task T9258
 */
export interface LlmUseResult {
  /** Provider written to `llm.default.provider`. */
  provider: ModelTransport;
  /** Model written to `llm.default.model` — `null` when not provided. */
  model: string | null;
  /** Config scope the write landed in (`'global'` for `cleo llm use`). */
  scope: 'project' | 'global';
}

/**
 * Parameters for `llm.profile` (mutate) — set `llm.roles[role]`.
 *
 * @task T9258
 */
export interface LlmProfileParams {
  /** Logical role name. */
  role: string;
  /** Provider transport for this role. */
  provider: ModelTransport;
  /** Optional model identifier for this role. */
  model?: string;
  /** Optional credential label to pin this role to a specific store entry. */
  credentialLabel?: string;
}

/**
 * Result envelope for `llm.profile`.
 *
 * @task T9258
 */
export interface LlmProfileResult {
  /** Role name written to `llm.roles[role]`. */
  role: string;
  /** Provider written for the role. */
  provider: ModelTransport;
  /** Model written for the role (or `null` when not supplied). */
  model: string | null;
  /** Credential label written for the role (or `null` when not supplied). */
  credentialLabel: string | null;
  /** Config scope the write landed in. */
  scope: 'project' | 'global';
}

/**
 * Parameters for `llm.test` (query).
 *
 * @task T9258
 */
export interface LlmTestParams {
  /** Provider transport to test. */
  provider: ModelTransport;
  /** Optional credential label to pin the test to a specific store entry. */
  label?: string;
  /** Optional model override. Defaults to the provider's implicit fallback. */
  model?: string;
}

/**
 * Result envelope for `llm.test`. Tokens are NEVER included.
 *
 * @task T9258
 */
export interface LlmTestResult {
  /** Provider transport that was probed. */
  provider: ModelTransport;
  /** Model identifier used for the probe. */
  model: string;
  /** End-to-end round-trip latency in ms. */
  latencyMs: number;
  /** Provider response identifier (e.g. Anthropic `msg_…`). `null` when unavailable. */
  providerResponseId: string | null;
  /** Redacted credential preview (last 4 chars) — confirms which entry was used. */
  credentialPreview: string;
  /** Resolution tier that produced the credential (`env`, `cred-file`, etc.). */
  credentialSource: CredentialSourceWire;
}

/**
 * Single `whoami` row — one entry per `RoleName`.
 *
 * @task T9258
 */
export interface LlmWhoamiEntry {
  /** Role name (`'extraction' | 'consolidation' | ...`). */
  role: string;
  /** Provider that would be picked for this role. */
  provider: ModelTransport;
  /** Model that would be used. */
  model: string;
  /** Which config tier produced the resolution. */
  source: ResolutionSource;
  /** Credential label, when the role pinned a specific store entry. */
  credentialLabel: string | undefined;
  /** Resolution tier of the eventual credential, when one was reachable. */
  credentialSource: CredentialSourceWire | undefined;
  /** Whether a usable credential exists for this role. */
  hasCredential: boolean;
}

/**
 * Parameters for `llm.whoami` (query). Reserved for future filters.
 *
 * @task T9258
 */
export interface LlmWhoamiParams {
  /** Optional role filter — when set, only that role is resolved. */
  role?: string;
}

/**
 * Result envelope for `llm.whoami`.
 *
 * @task T9258
 */
export interface LlmWhoamiResult {
  /** One entry per role resolved (filtered by `params.role` when set). */
  entries: LlmWhoamiEntry[];
}

/**
 * Parameters for `llm.systems-of-use` (query — the profile-picker enumeration).
 *
 * Reserved for future filters (e.g. by {@link SystemOfUsePickerEntry.kind}).
 *
 * @task T11751
 */
export interface LlmSystemsOfUseParams {
  /** Optional kind filter — when set, only that axis is enumerated. */
  kind?: SystemOfUseKind;
}

/**
 * Result envelope for `llm.systems-of-use` (query · T11751 · AC2).
 *
 * The merged picker surface: every builtin {@link SystemOfUse} plus every
 * runtime-registered system (`registerSystemOfUse`), so the TUI / Studio
 * profile picker can enumerate them from ONE op.
 *
 * @task T11751
 */
export interface LlmSystemsOfUseResult {
  /** One entry per builtin or registered system-of-use. */
  entries: SystemOfUsePickerEntry[];
}

// ProviderProfile interface lives in ./llm/provider-profile.ts (T9262).
// The generated catalog (packages/core/src/llm/generated/provider-profiles.ts)
// imports the canonical type from the contracts package and emits each
// generated entry as a plain ProviderProfile literal.

// ---------------------------------------------------------------------------
// llm auxiliary-status types (T9319)
// ---------------------------------------------------------------------------

/**
 * A single entry in the auxiliary fallback chain as surfaced by
 * `cleo llm auxiliary-status`.
 *
 * @task T9319
 */
export interface LlmAuxiliaryChainEntry {
  /** Provider transport identifier (e.g. `'anthropic'`, `'openrouter'`). */
  provider: ModelTransport;
  /** Optional pinned model for this provider. Omitted when using role-resolved default. */
  model?: string;
}

/**
 * Parameters for `llm.auxiliary-status` (query).
 *
 * @task T9319
 */
export interface LlmAuxiliaryStatusParams {
  /** Optional project root for config resolution. */
  projectRoot?: string;
}

/**
 * Result envelope for `llm.auxiliary-status` (query).
 *
 * @task T9319
 */
export interface LlmAuxiliaryStatusResult {
  /**
   * The active auxiliary fallback chain.
   *
   * When `source === 'config'`, reflects `llm.auxiliaryFallback` in config.
   * When `source === 'default'`, the built-in default chain is active.
   */
  chain: LlmAuxiliaryChainEntry[];
  /**
   * How the chain was resolved.
   *
   * - `'config'` — explicitly configured via `cleo config set llm.auxiliaryFallback`.
   * - `'default'` — no config found; built-in default chain in use.
   */
  source: 'config' | 'default';
  /** Human-readable config path users can set to change the chain. */
  configKey: string;
  /** Example value for the config key. */
  configExample: string;
}

// ---------------------------------------------------------------------------
// llm-status types (T9323)
// ---------------------------------------------------------------------------

/**
 * Resolved credential source for a single LLM provider.
 *
 * Mirrors the subset of `CredentialSource` relevant for human-facing status
 * output. `'none'` means no credential was found at any tier.
 *
 * @task T9323
 */
export type LlmProviderSourceWire = 'env' | 'cred-file' | 'claude-creds' | 'config' | 'none';

/**
 * Per-provider status entry emitted by `cleo memory llm-status`.
 *
 * @task T9323
 */
export interface LlmProviderStatusEntry {
  /** Provider identifier (e.g. `'anthropic'`, `'kimi-code'`). */
  provider: string;
  /** Which credential tier resolved the key, or `'none'` if unavailable. */
  resolvedSource: LlmProviderSourceWire;
  /** `true` when a usable credential was found. */
  hasCredential: boolean;
}

/**
 * Result envelope for `memory.llm-status` (query).
 *
 * @task T9323
 */
export interface LlmStatusResult {
  /** Legacy anthropic-only resolved source (kept for backward compat). */
  resolvedSource: string;
  /** `true` when an Anthropic credential is available (legacy compat field). */
  extractionEnabled: boolean;
  /** ISO timestamp of the most recent extraction run, or `null`. */
  lastExtractionRun: string | null;
  /** Suggested test command. */
  testCommand: string;
  /** Per-provider status for all known OAuth providers. */
  providers: LlmProviderStatusEntry[];
}
