/**
 * The system-tier Cleo orchestrator record and its status view (T15166).
 *
 * One owner-named orchestrator per owner (D051) lives in the CLEO system tier
 * on each device, outside any project: `<cleoHome>/orchestrator.json`. Install
 * and upgrade register it idempotently; `cleo orchestrator status` reads it with
 * the device, the registered projects and the live sessions from any directory.
 *
 * Spec: `cleo docs fetch cleo-orchestrator`.
 *
 * @task T15166
 * @epic T15152
 */

/**
 * The orchestrator's name: the owner named it `cleo` (D11286), so install and
 * upgrade register it under this name as the owner's choice.
 */
export const DEFAULT_ORCHESTRATOR_NAME = 'cleo';

/** File name of the orchestrator record under the CLEO home directory. */
export const ORCHESTRATOR_RECORD_FILE = 'orchestrator.json';

/** What registered or last changed the record. */
export type OrchestratorTrigger = 'install' | 'upgrade' | 'manual';

/**
 * Where the name came from: `owner` for the owner's choice (D11286 for
 * `cleo`, or `register --name`); `default` only on records written before
 * D11286, which `cleo orchestrator register --name cleo` confirms.
 */
export type OrchestratorNameSource = 'default' | 'owner';

/** The orchestrator record stored in the CLEO system tier (schema version 1). */
export interface OrchestratorRecord {
  /** Record schema version. */
  schemaVersion: 1;
  /** Owner-chosen persona name, lowercase kebab-case. */
  name: string;
  /** Whether the owner chose the name or it is still the default. */
  nameSource: OrchestratorNameSource;
  /** Local-only today; `nexus` once the cloud lease lands (T14935). */
  mode: 'local';
  /** Stable id of the device that registered the record. */
  deviceId: string;
  /** Host name of that device at registration. */
  hostname: string;
  /** `process.platform` of that device. */
  platform: string;
  /** ISO 8601 instant the record was first written. */
  registeredAt: string;
  /** What first wrote the record. */
  registeredBy: OrchestratorTrigger;
  /** ISO 8601 instant of the last change. */
  updatedAt: string;
}

/** Outcome of one registration attempt. */
export type OrchestratorRegisterOutcome =
  | 'created'
  | 'unchanged'
  | 'renamed'
  | 'would-create'
  | 'would-rename'
  | 'invalid';

/** Result of registering the orchestrator. */
export interface OrchestratorRegisterResult {
  /** What happened. */
  outcome: OrchestratorRegisterOutcome;
  /** Absolute path of the record. */
  path: string;
  /** The record after the attempt; null when none exists or it is unreadable. */
  record: OrchestratorRecord | null;
  /** Why the record was left alone, for `invalid`. */
  reason?: string;
}

/** A project registered on this device, as the orchestrator sees it. */
export interface OrchestratorProjectView {
  /** Canonical project id. */
  projectId: string;
  /** Registry name. */
  name: string;
  /** Absolute path on this device, or a placeholder for a remote row. */
  path: string;
  /** Recorded registry health. */
  healthStatus: string;
  /** The project lives on another device of the account. */
  remote: boolean;
}

/** A live agent session on this device, from the cross-project session manifest. */
export interface OrchestratorAgentView {
  /** Session id. */
  sessionId: string;
  /** Session name. */
  name: string | null;
  /** Owning project id, when the session was started in a registered project. */
  projectId: string | null;
  /** Owning project name, when known. */
  projectName: string | null;
  /** Project path recorded with the session. */
  projectPath: string | null;
  /** ISO 8601 session start. */
  startedAt: string | null;
}

/** `cleo orchestrator status` result. */
export interface OrchestratorStatus {
  /** A valid record exists. */
  registered: boolean;
  /** Absolute path of the record. */
  recordPath: string;
  /** The record, when registered. */
  orchestrator: OrchestratorRecord | null;
  /** The owner has chosen the name (the one-time question is answered). */
  nameConfirmed: boolean;
  /** This device. */
  device: { deviceId: string; hostname: string; platform: string };
  /** Every project in the registry. */
  projects: OrchestratorProjectView[];
  /** Active session rows on this device (see {@link OrchestratorStatus.agentsNote}). */
  agents: OrchestratorAgentView[];
  /**
   * What `agents` can and cannot show: active session-manifest rows, so a
   * session never ended still appears live, and agents that run no CLEO
   * session (AgentMBX-only) are not seen yet (T15170-T15174).
   */
  agentsNote: string;
  /** Parts that could not be read; the rest of the view is still returned. */
  warnings: string[];
  /** The next command, when something is missing. */
  fix?: string;
}
