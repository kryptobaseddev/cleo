import type { HostNegotiationState, HostPlugin } from '@cleocode/contracts/host-plugin/index.js';
import type { ResumeSummary } from '@cleocode/contracts/resume.js';

/** Every scenario in the host-plugin contract. */
export const HOST_CONFORMANCE_SCENARIO_IDS = [
  'C-01',
  'C-02',
  'C-03',
  'C-04',
  'C-05',
  'C-06',
  'C-07',
  'C-08',
  'C-09',
  'C-10',
  'C-11',
  'C-12',
  'C-13',
  'C-14',
  'C-15',
  'C-16',
  'C-17',
  'C-18',
  'C-19',
  'C-20',
] as const;

/** One host-neutral conformance scenario identifier. */
export type HostConformanceScenarioId = (typeof HOST_CONFORMANCE_SCENARIO_IDS)[number];

/** Outcome of one scenario. */
export interface HostConformanceScenarioResult {
  result: 'pass' | 'refused-as-declared' | 'fail';
  detail?: string;
}

/** The capability state and feature gaps pinned for one host. */
export interface HostConformanceCapability {
  state: HostNegotiationState;
  missing: string[];
}

/** Deterministic report produced by a contract-tier conformance run. */
export interface HostConformanceReport {
  schema: 'cleo.host-conformance/v1';
  hostId: string;
  tier: 'contract';
  capabilities: Record<string, HostConformanceCapability>;
  scenarios: Record<HostConformanceScenarioId, HostConformanceScenarioResult>;
  live: { status: 'not-run'; reason: string };
}

/** CLEO-owned task state used by the isolated project fixture. */
export interface HostFixtureTask {
  id: string;
  status: 'pending' | 'completed';
  depends: string[];
}

/** Mutable observations shared by the scripted host and the scenario runner. */
export interface HostFixtureState {
  cleoEpic: { id: string; title: string };
  cleoSessions: string[];
  cleoTasks: HostFixtureTask[];
  cleoClaims: Record<string, string>;
  mailbox: string;
  board: ResumeSummary;
  hostLocalTaskStatus: 'pending' | 'completed';
  foreignConfig: string;
  foreignInstructionText: string;
  managedInstructionCount: number;
  renderedBoards: ResumeSummary[];
  receipts: string[];
  deliveredResume: string[];
  spawnedWorkerSessionId: string | null;
  spawnedWorktreePath: string | null;
  spawnedDeniedTools: readonly string[];
  attempts: Map<string, { workerSessionId: string; state: string }>;
  goalTicks: number;
}

/** Deliberate adapter faults used by the suite's self-tests. */
export interface HostFixtureFaults {
  lostWorkerIdentity?: boolean;
  unstrippedLead?: boolean;
  localOnlyCompletion?: boolean;
  silentDegradation?: boolean;
  mailboxIdentityFailure?: boolean;
  sameHostPeer?: boolean;
  unavailableDeclaredIdentity?: boolean;
  readyTaskDegradation?: boolean;
  readyResumeDegradation?: boolean;
  droppedPeerHandoff?: boolean;
  goalTickRefusal?: boolean;
  undeclaredHookEvent?: boolean;
  driftedManifest?: boolean;
  minimalPorts?: boolean;
}

/** One isolated project, a host plugin and an independent peer boundary. */
export interface HostConformanceFixture {
  projectRoot: string;
  env: Readonly<Record<string, string | undefined>>;
  plugin: HostPlugin;
  peer: HostPlugin;
  state: HostFixtureState;
  dispose: () => void;
}
