/**
 * CLEO Spawn Adapter Types
 *
 * Type definitions for the spawn adapter system that wraps/extends
 * CAAMP SpawnAdapter interface. Self-contained version for contracts
 * (no dependency on @cleocode/caamp).
 *
 * @task T5236
 * @phase 1B
 */

import type { AgentSpawnCapability } from './agent-registry-v3.js';
import type { LeadDeniedTool, LeadMcpReport, WorkerMcpReport } from './operations/orchestrate.js';
import type { OrcaLeadTerminal, OrcaLeadTerminalLauncher } from './orca-execution.js';
import type { AgentSuiteOwnership, SpawnContext } from './spawn.js';
import type { TaskPipelineStageSource } from './task.js';

/**
 * Provider identifier for spawn operations.
 */
export type Provider = string;

/** Allocated worker identity carried unchanged from the task claim to launch. */
export interface SpawnWorkerSession {
  /** The worker's allocated CLEO_SESSION_ID, never the coordinator's. */
  readonly sessionId: string;
  /** The worker's claim identity, exported as CLEO_AGENT_ID. */
  readonly agentId: string;
  /** Actual execution role assigned by dispatch, never a classifier's persona. */
  readonly role?: AgentSpawnCapability;
}

/** Protocol selection source; task-stage priority requires explicit provenance. */
export type SpawnProtocolSource =
  | 'explicit'
  | 'pipelineStage'
  | 'kind'
  | 'label'
  | 'type'
  | 'keyword'
  | 'fallback';

/** Selected protocol and disclosed disagreements; no model grants authority. */
export interface SpawnProtocolResolution {
  /** Protocol rendered into the assignment. */
  readonly protocol: string;
  /** Highest-precedence source that selected the protocol. */
  readonly source: SpawnProtocolSource;
  /** Origin of the stored stage; an inherited/default/unknown stage is not explicit intent. */
  readonly pipelineStageSource?: TaskPipelineStageSource;
  /** Lower-precedence signals that disagree with the selection. */
  readonly conflicts: readonly string[];
}

/**
 * CAAMP-compatible spawn options (inlined for zero-dep contracts).
 */
export interface CAAMPSpawnOptions {
  /**
   * Capacity-aware routing hint — the id of the least-loaded registered agent
   * (Wave 6-C/D). Declared explicitly because `spawn-ops.ts` both writes it
   * and reads it back for the `SubagentStart`/`SubagentStop` payloads; under
   * the bare index signature it resolved to `unknown`, so
   * `options?.preferredAgent ?? \`worker-${taskId}\`` widened to `{}` and the
   * agentId silently lost its type. @task T12071
   */
  preferredAgent?: string;
  [key: string]: unknown;
}

/**
 * CAAMP-compatible spawn result (inlined for zero-dep contracts).
 */
export interface CAAMPSpawnResult {
  instanceId: string;
  output: string;
  exitCode: number;
  [key: string]: unknown;
}

/**
 * CLEO-specific spawn context
 * Extends CAAMP options with CLEO task and protocol metadata
 */
export interface CLEOSpawnContext {
  /** Task ID being spawned */
  taskId: string;

  /** Protocol to use for the spawned task */
  protocol: string;

  /** Authority and conflicting task signals for the selected protocol. */
  protocolResolution?: SpawnProtocolResolution;

  /** Allocated worker session and claim identity for the execution backend. */
  workerSession?: SpawnWorkerSession;

  /** Coordinator session for correlation only; never a worker binding. */
  coordinatorSessionId?: string | null;

  /** Fully-resolved prompt to send to subagent */
  prompt: string;

  /** Provider to use for spawning */
  provider: Provider;

  /** CAAMP-compatible spawn options */
  options: CAAMPSpawnOptions;

  /** Project root or working directory for provider-specific files and process execution */
  workingDirectory?: string;

  /** Token resolution information for the prompt */
  tokenResolution?: TokenResolution;

  /**
   * Tools to remove from the spawned agent; set only for a lead spawn under
   * the lead/worker split. The spawn bridge forwards it as
   * `SpawnContext.leadDeniedTools` and refuses the spawn with
   * `E_LEAD_TOOLS_UNSTRIPPED` when the provider does not declare
   * `leadToolStrip: 'enforced'`. Absent or empty for a worker spawn.
   *
   * @task T14357
   */
  leadDeniedTools?: readonly LeadDeniedTool[];
  /**
   * Called with the lead process's pid as soon as the provider starts it, so
   * the lead record can name it (T14363). Lead spawns only.
   */
  onLeadStarted?: (pid: number) => void;
  /**
   * Called with the spawned root process's pid as soon as the provider starts
   * it, so the signing broker can bind the session's identity to the worker's
   * process tree (T15383).
   */
  onProcessStarted?: (pid: number) => void | Promise<void>;
  /** Forwarded as {@link SpawnContext.scratch}: where the start gate has its folder (T16855). */
  scratch?: SpawnContext['scratch'];
  /** Host the provider's guarded lead argv after verifying its local owner terminal. */
  leadTerminalLauncher?: OrcaLeadTerminalLauncher;
  /**
   * MCP servers a worker spawn loads, by name (T15065); forwarded as
   * `SpawnContext.workerMcpServers`. Absent for a lead spawn.
   */
  workerMcpServers?: readonly string[];
  /** Forwarded as {@link SpawnContext.workerLimits} (T16869). */
  workerLimits?: SpawnContext['workerLimits'];
}

/**
 * CLEO spawn result
 * Extends CAAMP SpawnResult with CLEO-specific timing and metadata
 */
export interface CLEOSpawnResult extends CAAMPSpawnResult {
  /** Task ID that was spawned */
  taskId: string;

  /** Provider ID used for the spawn */
  providerId: string;

  /** Timing information for the spawn operation */
  timing: {
    /** ISO timestamp when spawn started */
    startTime: string;
    /** ISO timestamp when spawn completed (if finished) */
    endTime?: string;
    /** Duration in milliseconds */
    durationMs?: number;
  };

  /**
   * Terminal (or in-flight) state of the spawned agent.
   *
   * Declared explicitly because `spawn-ops.ts` reads `result.status` to build
   * the `SubagentStop` hook payload. Inherited from `CAAMPSpawnResult`'s bare
   * `[key: string]: unknown` it resolved to `unknown`, so the value flowed
   * into a typed payload field unchecked — and it does not even share that
   * field's vocabulary ('completed' here vs 'complete' there). @task T12071
   */
  status?: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

  /**
   * Containment handle (pid/pgid/scope) of a worker left running, passed on
   * from the provider's `SpawnResult` so the worker record can store it.
   * @task T14359
   */
  ownership?: AgentSuiteOwnership;

  /** MCP servers a lead spawn loaded, passed on from `SpawnResult` (T14423). */
  leadMcp?: LeadMcpReport;

  /** MCP servers a worker spawn loaded, passed on from `SpawnResult` (T15065). */
  workerMcp?: WorkerMcpReport;

  /** A running lead's private temp directory, from `SpawnResult` (T14363). */
  leadTempDir?: string;
  /** Exact local Orca terminal hosting a guarded lead. */
  leadTerminal?: OrcaLeadTerminal;

  /** Reference to manifest entry if output was captured */
  manifestEntryId?: string;
}

/**
 * Spawn adapter interface
 * Wraps CAAMP SpawnAdapter with CLEO-specific context and result types
 */
export interface CLEOSpawnAdapter {
  /** Unique identifier for this adapter instance */
  readonly id: string;

  /** Whether the provider holds a new process at a start gate (T16855). */
  readonly startGate?: boolean;

  /** Whether the provider can limit the dollars and the time of a worker (T16869). */
  readonly workerLimits?: boolean;

  /** Provider ID this adapter uses */
  readonly providerId: string;

  /**
   * Check if this adapter can spawn in the current environment
   * @returns Promise resolving to true if spawning is possible
   */
  canSpawn(): Promise<boolean>;

  /**
   * Execute a spawn using the provider's native mechanism
   * @param context - Fully-resolved spawn context
   * @returns Promise resolving to spawn result
   * @throws SpawnExecutionError if spawn fails
   */
  spawn(context: CLEOSpawnContext): Promise<CLEOSpawnResult>;

  /**
   * List currently running spawns
   * @returns Promise resolving to array of running spawn results
   */
  listRunning(): Promise<CLEOSpawnResult[]>;

  /**
   * Terminate a running spawn
   * @param instanceId - ID of the spawn instance to terminate
   * @returns Promise that resolves when termination is complete
   */
  terminate(instanceId: string): Promise<void>;
}

/**
 * Token resolution information for prompt processing
 */
export interface TokenResolution {
  /** Array of resolved token identifiers */
  resolved: string[];
  /** Array of unresolved token identifiers */
  unresolved: string[];
  /** Total number of tokens processed */
  totalTokens: number;
}

/**
 * Spawn status values
 */
export type SpawnStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
