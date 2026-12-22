import type { EngineResult } from '../engine-result.js';
import type { GoalRuntimeInstall, GoalRuntimeStatus } from '../goal-runtime.js';
import type { HookJsonValue } from '../heavy-command-hook.js';
import type { ProjectHookDeliveryResult } from '../project-hook-delivery.js';
import type { HookInvocation } from '../project-hooks.js';
import type { ResumeSummary } from '../resume.js';
import type { SpawnContext } from '../spawn.js';
import type { HostManifest, HostProbeResult } from './manifest.js';

/** CLEO's result envelope returned by every host port operation. */
export type HostResult<T> = EngineResult<T>;

/** Read-only inputs supplied to a host probe. */
export interface HostProbeContext {
  /** Canonical project checkout being inspected. */
  projectRoot: string;
}

/** Host access to CLEO's task system of record. */
export interface HostTasksPort {
  /** Describe the host's available CLEO access routes. */
  access(): Promise<HostResult<{ route: 'cli' | 'mcp' | 'both'; cleoVersion: string }>>;
  /** Render a CLEO-owned board without turning it into host-local task state. */
  render?(view: ResumeSummary): Promise<HostResult<void>>;
}

/** Native run identity used to collect host receipts. */
export interface HostRunRef {
  hostId: string;
  nativeRef: string;
  sessionId: string;
  taskId: string;
}

/** A host observation submitted to CLEO's evidence validators. */
export interface HostReceipt {
  kind: 'worker-report' | 'hook-run' | 'goal-outcome';
  hostId: string;
  taskId: string;
  sessionId: string;
  nativeRef: string;
  sha256: string;
  observedAt: string;
}

/** Collection of evidence candidates from a host run. */
export interface HostEvidencePort {
  /** Collect receipts without assigning them a CLEO verdict. */
  collect(ref: HostRunRef): Promise<HostResult<HostReceipt[]>>;
}

/** Installation and status access for a host goal runtime. */
export interface HostGoalsPort {
  /** Install or preview installation of the goal runtime. */
  install(projectRoot: string, opts: { dryRun: boolean }): Promise<HostResult<GoalRuntimeInstall>>;
  /** Read the versioned goal runtime status. */
  status(projectRoot: string): Promise<HostResult<GoalRuntimeStatus>>;
  /** Return the native command that starts a drafted goal, when one exists. */
  startCommand(contractPath: string): HostResult<string | null>;
}

/** Stable native conversation identity resolved by a host. */
export interface HostSessionRef {
  hostId: string;
  nativeSessionId: string | null;
  stability: 'resumable' | 'stable' | 'process';
  agentKey: string | null;
}

/** Resolution of CLEO sessions to native host conversations. */
export interface HostIdentityPort {
  /** Resolve the current conversation, or refuse to guess between agents. */
  resolve(
    env: Readonly<Record<string, string | undefined>>,
  ): Promise<HostResult<HostSessionRef | null>>;
}

/** Expiring host presence observation. */
export interface HostPresence {
  mailbox: string | null;
  hostId: string;
  state: 'working' | 'idle' | 'gone' | 'unknown';
  observedAt: string;
  taskId: string | null;
}

/** Host-specific presence observations that supplement AgentMBX. */
export interface HostPresencePort {
  /** List current observations without changing CLEO claims. */
  list(projectRoot: string): Promise<HostResult<HostPresence[]>>;
}

/** Canonical hook invocation emitted by a host adapter. */
export type HostHookEvent = HookInvocation;

/** CLEO's provider-neutral answer to a native host hook. */
export type HostHookAnswer =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'rewrite'; input: HookJsonValue }
  | { action: 'context'; text: string };

/** Translation and synchronization of host lifecycle hooks. */
export interface HostHooksPort {
  /** Preview, apply, or remove CLEO-owned hook entries. */
  sync(opts: {
    projectRoot: string;
    mode: 'preview' | 'apply' | 'remove';
  }): Promise<HostResult<ProjectHookDeliveryResult>>;
  /** Translate one native payload into CLEO's canonical invocation. */
  decode(native: HookJsonValue): HostResult<HostHookEvent | null>;
  /** Encode CLEO's answer in the host's native protocol. */
  encode(answer: HostHookAnswer): HostResult<{ stdout: string; stderr: string; exitCode: number }>;
}

/** Idempotent host spawn request. */
export interface HostSpawnRequest {
  context: SpawnContext;
  role: 'worker' | 'lead';
  worktreePath: string;
  workerSessionId: string;
  attemptId: string;
}

/** Admission decision persisted before a host start is attempted. */
export interface HostSpawnAdmission {
  attemptId: string;
  admitted: boolean;
  reason: string | null;
  fix: string | null;
}

/** Observable state of one host spawn attempt. */
export interface HostAttempt {
  attemptId: string;
  nativeRef: string | null;
  state: 'starting' | 'running' | 'stopped' | 'failed' | 'uncertain';
  lastError: string | null;
}

/** Guarded spawning and observation of host agent processes. */
export interface HostSpawnPort {
  /** Validate policy and reserve an attempt before any process starts. */
  preflight(req: HostSpawnRequest): Promise<HostResult<HostSpawnAdmission>>;
  /** Start an admitted attempt exactly once. */
  start(req: HostSpawnRequest, admission: HostSpawnAdmission): Promise<HostResult<HostAttempt>>;
  /** Observe an existing attempt without spawning a replacement. */
  observe(attempt: HostAttempt): Promise<HostResult<HostAttempt>>;
  /** Stop exactly the observed attempt. */
  stop(attempt: HostAttempt): Promise<HostResult<HostAttempt>>;
}

/** Delivery of CLEO-owned resume and handoff context. */
export interface HostResumePort {
  /** Deliver resume text to a new or resumed native conversation. */
  deliver(
    ref: HostSessionRef,
    text: string,
  ): Promise<HostResult<{ delivered: boolean; via: string }>>;
}

/** Result of synchronizing CLEO-managed host context. */
export interface HostContextSync {
  state: 'planned' | 'current' | 'updated';
  files: string[];
  diagnostics: string[];
  nativeTrust: 'unverified';
}

/** Host instruction, skill, transcript, and context-usage integration. */
export interface HostContextPort {
  /** Preview or apply CLEO-managed context while preserving foreign text. */
  syncInstructions(
    projectRoot: string,
    mode: 'preview' | 'apply',
  ): Promise<HostResult<HostContextSync>>;
  /** Read current token usage when the host exposes it. */
  usage?(
    ref: HostSessionRef,
  ): Promise<HostResult<{ usedTokens: number; limitTokens: number } | null>>;
  /** Read a private local transcript when the host exposes it. */
  transcript?(ref: HostSessionRef): Promise<HostResult<string | null>>;
}

/** Typed ports for all nine host capabilities. */
export interface HostPorts {
  tasks: HostTasksPort;
  evidence: HostEvidencePort;
  goals: HostGoalsPort;
  identity: HostIdentityPort;
  presence: HostPresencePort;
  hooks: HostHooksPort;
  spawn: HostSpawnPort;
  resume: HostResumePort;
  context: HostContextPort;
}

/** One host adapter and its declared capabilities. */
export interface HostPlugin {
  readonly manifest: HostManifest;
  /** Probe the real host boundary without mutating it. */
  probe(ctx: HostProbeContext): Promise<HostResult<HostProbeResult>>;
  readonly ports: Partial<HostPorts>;
}
