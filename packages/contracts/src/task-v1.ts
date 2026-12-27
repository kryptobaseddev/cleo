/** AgentMBX task/v1 operation names used by the CLEO ledger mapping. */
export type TaskV1Op =
  | 'claim'
  | 'release'
  | 'progress'
  | 'block'
  | 'unblock'
  | 'decompose'
  | 'handoff'
  | 'review_request'
  | 'verdict'
  | 'done';

/** AgentMBX task/v1 message stages. */
export type TaskV1Stage = 'intent' | 'applied' | 'refused';

/** Signed task/v1 control-plane metadata mirrored from AgentMBX's protocol contract. */
export interface TaskV1Meta {
  /** Protocol version. */
  v: 'task/v1';
  /** Operation requested or reported. */
  op: TaskV1Op;
  /** Intent, applied result or refusal. */
  stage: TaskV1Stage;
  /** CLEO task identifier. */
  task: string;
  /** Sender-local sequence for this task. */
  seq: number;
  /** Relay project slug, when present. */
  project?: string;
  /** Claim generation this operation acts under or reports. */
  epoch?: number;
  /** Intent expiry as an ISO-8601 UTC instant. */
  expires_at?: string;
  /** CLEO or gate-38 refusal identifier. */
  code?: string;
  /** Holder recorded by CLEO for an applied or refused claim. */
  holder?: { agent: string; session?: string };
  /** CLEO lease expiry for an applied claim. */
  lease_expires_at?: string;
  /** Claim mode. */
  mode?: 'acquire' | 'renew' | 'take-over' | 'force';
  /** Progress state. */
  state?: 'active' | 'testing' | 'in_review' | 'paused';
  /** Progress percentage. */
  pct?: number;
  /** Blocking task ids. */
  blocked_by?: string[];
  /** Kind of help needed to unblock. */
  needs?: 'owner' | 'agent' | 'external';
  /** Number of children requested or created. */
  children?: number;
  /** Created child task ids. */
  child_ids?: string[];
  /** Handoff target. */
  to?: string;
  /** Pull request number. */
  pr?: number;
  /** Reviewed commit. */
  head?: string;
  /** Acceptance criteria aliases. */
  acs?: string[];
  /** Requested reviewer. */
  reviewer?: string;
  /** Acceptance criterion alias. */
  ac?: string;
  /** Review verdict. */
  verdict?: 'met' | 'unmet';
  /** Review packet digest. */
  packet_sha256?: string;
  /** Completion commit. */
  commit?: string;
}

/** Verified sender attribution derived from an AgentMBX envelope. */
export interface TaskV1Actor {
  /** Full mailbox address. */
  address: string;
  /** Mailbox name without its host. */
  agent: string;
  /** Signing host name. */
  host: string;
  /** Pinned signing host key fingerprint. */
  host_key: string | null;
  /** Sender attestation recorded by the host. */
  verification: 'leased' | 'unverified' | 'cloud-delegated';
  /** Signed sub-agent label, when present. */
  on_behalf_of: string | null;
  /** Whether the receiver verified the host key and sender host. */
  verified: boolean;
  /** Whether the sender also holds a live identity lease. */
  leased: boolean;
}

/** A task/v1 result ready for signed transport and durable replay. */
export interface TaskV1ResultMessage {
  /** Sealed response body. */
  body: string;
  /** Signed task metadata. */
  metadata: { task: TaskV1Meta };
  /** task/v1 result subject. */
  subject: string;
  /** AgentMBX envelope kind. */
  kind: string;
  /** Whether the response needs a reply. */
  needsReply: boolean;
  /** Stable response idempotency key. */
  idempotencyKey: string;
}

/** A durable operation-result row for one verified sender and task sequence. */
export interface TaskV1StoredResult {
  /** Verified key, address, project, task and sequence joined with NUL. */
  key: string;
  /** Operation fingerprint; a different operation with this key is a conflict. */
  fingerprint: string;
  /** Verified single-use grant id consumed by this operation. */
  grantJti: string;
  /** Signed result message to replay. */
  result: TaskV1ResultMessage;
  /** ISO-8601 instant after which the result is no longer replayed. */
  expiresAt: string;
  /** ISO-8601 first-write instant. */
  createdAt: string;
  /** ISO-8601 last-write instant. */
  updatedAt: string;
  /** Listener instance that owns a pending operation. */
  ownerId?: string;
  /** ISO-8601 last listener heartbeat for a pending operation. */
  ownerHeartbeatAt?: string;
}

/** Sealed prose carried by a task/v1 body. */
export interface TaskV1BodyContent {
  /** Progress note. */
  note?: string;
  /** Block or refusal reason. */
  reason?: string;
  /** Requested child specifications. */
  children?: { title: string; acceptance: string[] }[];
  /** Opaque Nexus-issued compact JWS authorizing this intent. */
  mutation_grant?: string;
}

/** Current provider-neutral task coordination conformance version. */
export const TASK_V1_CONFORMANCE_VERSION = 1;

/** Shared adversarial scenarios every harness must pass without live model access. */
export const TASK_V1_CONFORMANCE_SCENARIOS = [
  'identity-continuity',
  'authorized-completion',
  'replay-protection',
  'stale-epoch',
  'delegation-limits',
  'orchestrator-reporting',
  'crash-recovery',
  'handoff',
  'unauthenticated-sender',
] as const;

/** One scenario in the shared task coordination suite. */
export type TaskV1ConformanceScenario = (typeof TASK_V1_CONFORMANCE_SCENARIOS)[number];

/** Deterministic report for one offline harness conformance run. */
export interface TaskV1HarnessConformanceReport {
  /** Report schema and version. */
  schema: 'cleo.task-v1-harness-conformance/v1';
  /** Scenario contract version. */
  version: typeof TASK_V1_CONFORMANCE_VERSION;
  /** Harness adapter implementation under test. */
  harness: 'claude-code' | 'opencode' | 'codex' | 'kimi';
  /** Outcome of each shared scenario. */
  scenarios: Partial<Record<TaskV1ConformanceScenario, 'pass' | 'fail'>>;
  /** Live CLI/model depth is separately authorized and never implied by this report. */
  live: { status: 'not-run'; reason: string };
}
