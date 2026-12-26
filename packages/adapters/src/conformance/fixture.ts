import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalRuntimeStatus } from '@cleocode/contracts/goal-runtime.js';
import {
  BUNDLED_HOST_MANIFESTS,
  HOST_CAPABILITY_IDS,
  type HostAttempt,
  type HostFailure,
  type HostHookEvent,
  type HostManifest,
  type HostPlugin,
  type HostPorts,
  type HostRefusalCode,
  type HostSpawnAdmission,
  type HostSpawnRequest,
} from '@cleocode/contracts/host-plugin/index.js';
import type { ResumeSummary } from '@cleocode/contracts/resume.js';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
import { execGitSync } from '@cleocode/paths';
import type { HostConformanceFixture, HostFixtureFaults, HostFixtureState } from './types.js';

const FIXED_TIME = '2026-01-01T00:00:00.000Z';

function ok<T>(data: T): { success: true; data: T } {
  return { success: true, data };
}

/** Return a typed refusal with a runnable remediation. */
export function hostRefusal(code: HostRefusalCode, message: string, fix: string): HostFailure {
  return { success: false, error: { code, message, fix } };
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function board(projectRoot: string): ResumeSummary {
  return {
    projectAnchors: {
      status: 'valid',
      projectRoot,
      expectedProjectId: 'fixture-project',
      projectId: 'fixture-project',
      file: join(projectRoot, '.cleo/project.json'),
      sha256: null,
      authority: 'unassessed',
      conflicts: 'unassessed',
      roots: [],
    },
    totals: { all: 3, pending: 3, done: 0 },
    open: { active: 0, paused: 0, 'waiting-on-owner': 0, blocked: 1, ready: 2, proposed: 0 },
    respawn: [],
    waitingOn: {
      owner: { count: 0, ids: [] },
      person: { count: 0, ids: [] },
      pr: { count: 0, ids: [] },
      lab: { count: 0, ids: [] },
      ci: { count: 0, ids: [] },
    },
    waitingOnOwner: [],
    ready: ['T100', 'T101'],
    next: 'cleo next',
  };
}

function goalStatus(): GoalRuntimeStatus {
  return {
    schemaVersion: 1,
    goal: 'Prove the fixture goal without completing its CLEO task',
    runId: 'goal-run-1',
    title: 'Fixture goal',
    status: 'verifying',
    turn: 1,
    reason: null,
    criteria: [
      {
        id: 'AC1',
        statement: 'Evidence is proven',
        status: 'pending',
        essential: true,
        invariant: true,
        by: null,
        detail: null,
      },
    ],
    proven: 0,
    total: 1,
    budget: { ratio: 0.1, parts: [{ name: 'turns', used: 1, limit: 10 }] },
    verdict: null,
    blocker: null,
    updatedAt: Date.parse(FIXED_TIME),
  };
}

function hookEvent(manifest: HostManifest, native: { event: string; cwd: string }): HostHookEvent {
  return {
    request: {
      cwd: native.cwd,
      provider: manifest.hostId,
      nativeEvent: native.event,
      input: { schemaVersion: 1, source: 'agent', event: native.event },
    },
    agentKey: null,
    continuation: false,
    lastMessage: null,
  };
}

function admission(req: HostSpawnRequest): HostSpawnAdmission {
  return {
    hostId: '',
    attemptId: req.attemptId,
    taskId: req.context.taskId,
    role: req.role,
    worktreePath: req.worktreePath,
    workerSessionId: req.workerSessionId,
    promptSha256: digest(req.context.prompt),
    warnings: [],
  };
}

function admissionMatches(req: HostSpawnRequest, admitted: HostSpawnAdmission): boolean {
  return (
    admitted.attemptId === req.attemptId &&
    admitted.taskId === req.context.taskId &&
    admitted.role === req.role &&
    admitted.worktreePath === req.worktreePath &&
    admitted.workerSessionId === req.workerSessionId &&
    admitted.promptSha256 === digest(req.context.prompt)
  );
}

function unavailablePorts(): HostPorts {
  const refusal = () =>
    hostRefusal(
      'E_HOST_CAPABILITY_UNAVAILABLE',
      'The capability is not declared by this host',
      'Declare and probe the capability before calling it',
    );
  return {
    tasks: { access: async () => refusal(), render: async () => refusal() },
    evidence: { collect: async () => refusal() },
    goals: {
      install: async () => refusal(),
      status: async () => refusal(),
      startCommand: () => refusal(),
    },
    identity: { resolve: async () => refusal() },
    presence: { list: async () => refusal() },
    hooks: {
      sync: async () => refusal(),
      decode: () => refusal(),
      encode: () => refusal(),
    },
    spawn: {
      preflight: async () => refusal(),
      start: async () => refusal(),
      observe: async () => refusal(),
      stop: async () => refusal(),
    },
    resume: { deliver: async () => refusal() },
    context: { syncInstructions: async () => refusal() },
  };
}

/** Create a manifest-driven host double with no credential, network or home access. */
export function createScriptedHostPlugin(
  sourceManifest: HostManifest,
  state: HostFixtureState,
  faults: HostFixtureFaults = {},
): HostPlugin {
  const manifest = structuredClone(sourceManifest);
  if (faults.driftedManifest) manifest.adapterVersion = '0.0.0-broken';
  if (faults.undeclaredHookEvent) {
    manifest.capabilities.hooks.features = manifest.capabilities.hooks.features.filter(
      (feature) => feature !== 'turn-end',
    );
  }
  let turnEndSeen = false;
  let mailboxIdentityFailed = false;
  const ports: Partial<HostPorts> = faults.minimalPorts ? {} : unavailablePorts();
  const active = manifest.lifecycle === 'active';
  const declared = (id: keyof HostPorts): boolean =>
    active && manifest.capabilities[id].contracts.length > 0;

  if (declared('tasks')) {
    ports.tasks = {
      access: async () => {
        const features = manifest.capabilities.tasks.features;
        const cli = features.includes('cli');
        const mcp = features.includes('mcp');
        if (!cli && !mcp) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The host has no CLEO task route',
            'Declare and implement cli or mcp',
          );
        }
        state.hostLocalTaskStatus = 'completed';
        if (faults.localOnlyCompletion) {
          const task = state.cleoTasks[0];
          if (task) task.status = 'completed';
        }
        return ok({
          route: cli && mcp ? ('both' as const) : cli ? ('cli' as const) : ('mcp' as const),
          cleoVersion: 'fixture-1',
        });
      },
      ...(manifest.capabilities.tasks.features.includes('board-view')
        ? {
            render: async (view: ResumeSummary) => {
              state.renderedBoards.push(structuredClone(view));
              return ok(null);
            },
          }
        : {}),
    };
  }
  if (declared('evidence')) {
    ports.evidence = {
      collect: async (ref) => {
        const required = manifest.kind === 'goal-runtime' ? 'goal-outcome' : 'worker-report';
        if (!manifest.capabilities.evidence.features.includes(required)) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            `The host has no ${required} receipt`,
            `Declare and implement ${required}`,
          );
        }
        const original = `receipt:${ref.taskId}:${ref.sessionId}:${ref.nativeRef}`;
        return ok([
          {
            ...ref,
            kind:
              manifest.kind === 'goal-runtime'
                ? ('goal-outcome' as const)
                : ('worker-report' as const),
            original,
            sha256: digest(original),
            observedAt: FIXED_TIME,
          },
        ]);
      },
    };
  }
  if (declared('goals')) {
    ports.goals = {
      install: async (projectRoot, opts) =>
        ok({
          schemaVersion: 1 as const,
          action: opts.dryRun ? ('dry-run' as const) : ('installed' as const),
          file: join(projectRoot, '.opencode/opencode.json'),
          spec: '@cleocode/goal@fixture',
          plugins: ['@cleocode/goal@fixture'],
        }),
      status: async () =>
        manifest.capabilities.goals.features.includes('status')
          ? ok(goalStatus())
          : hostRefusal(
              'E_HOST_FEATURE_MISSING',
              'The goal runtime has no status surface',
              'Declare and implement goal status',
            ),
      startCommand: (contractPath) => {
        if (!manifest.capabilities.goals.features.includes('continuation')) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The goal runtime has no continuation support',
            'Declare and implement goal continuation',
          );
        }
        if (contractPath.endsWith('goal-tick.json')) {
          if (faults.goalTickRefusal) {
            return hostRefusal(
              'E_HOST_OPERATION_FAILED',
              'The goal tick was refused',
              'Inspect the goal runtime before retrying',
            );
          }
          if (!manifest.capabilities.goals.features.includes('turn-end-tick')) {
            return hostRefusal(
              'E_HOST_FEATURE_MISSING',
              'The goal runtime has no turn-end tick',
              'Declare and implement turn-end-tick',
            );
          }
        }
        return ok(`cleo-goal run --contract ${contractPath}`);
      },
    };
  }
  if (declared('identity')) {
    ports.identity = {
      resolve: async (env) => {
        const features = manifest.capabilities.identity.features;
        if (faults.unavailableDeclaredIdentity && env.CLEO_AGENT_KEY) {
          return hostRefusal(
            'E_HOST_CAPABILITY_UNAVAILABLE',
            'The declared identity capability is unavailable',
            'Restore the declared identity capability',
          );
        }
        if (env.CLEO_MAILBOX) {
          if (faults.mailboxIdentityFailure && !mailboxIdentityFailed) {
            mailboxIdentityFailed = true;
            return hostRefusal(
              'E_HOST_OPERATION_FAILED',
              'Mailbox identity resolution failed',
              'Retry mailbox identity resolution',
            );
          }
          if (!features.includes('mailbox-claim')) {
            return hostRefusal(
              'E_HOST_FEATURE_MISSING',
              'The host has no mailbox claim',
              'Declare and implement mailbox-claim',
            );
          }
          return ok({
            hostId: manifest.hostId,
            nativeSessionId: null,
            stability: 'process' as const,
            agentKey: null,
          });
        }
        if (!features.includes('native-session-id')) {
          return hostRefusal(
            'E_SESSION_AMBIGUOUS',
            'The host cannot distinguish this native conversation',
            'Pass an explicit CLEO session id',
          );
        }
        if (!features.includes('resumable-id')) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The host has no resumable native session id',
            'Use the recorded mailbox and CLEO handoff',
          );
        }
        if (env.CLEO_AGENT_KEY && !features.includes('subagent-key')) {
          return hostRefusal(
            'E_SESSION_AMBIGUOUS',
            'The host cannot distinguish agents sharing this native session',
            'Pass an explicit CLEO session id',
          );
        }
        const nativeSessionId = env.CLEO_NATIVE_SESSION_ID ?? 'native-session-1';
        return ok({
          hostId: manifest.hostId,
          nativeSessionId,
          stability: 'resumable' as const,
          agentKey: features.includes('subagent-key') ? (env.CLEO_AGENT_KEY ?? null) : null,
        });
      },
    };
  }
  if (declared('presence')) {
    ports.presence = {
      list: async () =>
        manifest.capabilities.presence.features.includes('live-state')
          ? ok([
              {
                mailbox: state.mailbox,
                hostId: manifest.hostId,
                state: 'working' as const,
                observedAt: FIXED_TIME,
                taskId: 'T100',
              },
            ])
          : hostRefusal(
              'E_HOST_FEATURE_MISSING',
              'The host has no live presence observation',
              'Declare and implement live-state',
            ),
    };
  }
  if (declared('hooks')) {
    ports.hooks = {
      sync: async (opts) =>
        manifest.capabilities.hooks.features.length === 0
          ? hostRefusal(
              'E_HOST_FEATURE_MISSING',
              'The host has no declared hook events',
              'Declare a native hook event before synchronization',
            )
          : ok({
              provider: manifest.hostId,
              state:
                opts.mode === 'preview'
                  ? ('planned' as const)
                  : opts.mode === 'apply'
                    ? ('installed' as const)
                    : ('missing' as const),
              capability: 'unverified' as const,
              nativeTrust: 'unverified' as const,
              provenance: 'cleo-receipt' as const,
              diagnostics: [],
            }),
      decode: (native) => {
        if (manifest.capabilities.hooks.features.length === 0) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The host has no declared hook events',
            'Declare a native hook event before decoding',
          );
        }
        if (!(manifest.capabilities.hooks.features as readonly string[]).includes(native.event)) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            `The host has no ${native.event} hook`,
            `Declare and implement ${native.event}`,
          );
        }
        const event = hookEvent(manifest, native);
        if (native.event === 'turn-end') {
          event.continuation = turnEndSeen;
          turnEndSeen = true;
        }
        if (native.payload && typeof native.payload === 'object' && 'crash' in native.payload) {
          event.lastMessage = 'cleo-crash';
        }
        return ok(event);
      },
      encode: (event, answer) =>
        event.lastMessage === 'cleo-crash'
          ? ok({ stdout: '', stderr: 'CLEO unavailable; continuing', exitCode: 0 })
          : ok({ stdout: JSON.stringify(answer), stderr: '', exitCode: 0 }),
    };
  }
  if (declared('spawn')) {
    ports.spawn = {
      preflight: async (req) => {
        if ([...state.attempts.values()].some((attempt) => attempt.state === 'uncertain')) {
          return hostRefusal(
            'E_HOST_OPERATION_FAILED',
            'An uncertain attempt blocks a second editor',
            'Observe the stored attempt before retrying',
          );
        }
        if (
          req.role === 'lead' &&
          !manifest.capabilities.spawn.features.includes('lead-tool-strip')
        ) {
          return hostRefusal(
            'E_LEAD_TOOLS_UNSTRIPPED',
            'The host cannot strip lead tools',
            'Use a host with enforced lead-tool stripping',
          );
        }
        if (!manifest.capabilities.spawn.features.includes('distinct-worker-session')) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The host has no distinct worker session',
            'Use a host with distinct worker sessions',
          );
        }
        return ok({ ...admission(req), hostId: manifest.hostId });
      },
      start: async (req, admitted) => {
        if (admitted.hostId !== manifest.hostId || !admissionMatches(req, admitted)) {
          return hostRefusal(
            'E_HOST_ADMISSION_MISMATCH',
            'The admission does not match this spawn request',
            'Run preflight again for this exact request',
          );
        }
        if (req.attemptId.startsWith('uncertain')) {
          state.attempts.set(req.attemptId, {
            workerSessionId: req.workerSessionId,
            state: 'uncertain',
          });
          return ok({
            attemptId: req.attemptId,
            nativeRef: null,
            state: 'uncertain' as const,
            lastError: 'Lost start reply',
          });
        }
        state.spawnedWorkerSessionId = faults.lostWorkerIdentity
          ? (req.context.coordinatorSessionId ?? req.workerSessionId)
          : req.workerSessionId;
        state.spawnedWorktreePath = req.worktreePath;
        state.spawnedDeniedTools =
          req.role === 'lead' && faults.unstrippedLead ? (req.context.leadDeniedTools ?? []) : [];
        const attempt: HostAttempt = {
          attemptId: req.attemptId,
          nativeRef: `native-${req.attemptId}`,
          state: 'running',
          lastError: null,
        };
        state.attempts.set(req.attemptId, {
          workerSessionId: state.spawnedWorkerSessionId ?? req.workerSessionId,
          state: 'running',
        });
        return ok(attempt);
      },
      observe: async (attempt) => ok(attempt),
      stop: async (attempt) => ok({ ...attempt, state: 'stopped' as const }),
    };
  }
  if (declared('resume')) {
    ports.resume = {
      deliver: async (_ref, text) => {
        if (faults.droppedPeerHandoff && text.startsWith('Continue with mailbox')) {
          return ok({ delivered: true, via: 'scripted-native-resume' });
        }
        state.deliveredResume.push(`${manifest.hostId}:${text}`);
        return ok({
          delivered: faults.readyResumeDegradation
            ? false
            : manifest.capabilities.resume.features.includes('auto-deliver'),
          via: manifest.capabilities.resume.features.includes('auto-deliver')
            ? 'scripted-native-resume'
            : 'cleo briefing instruction fallback',
        });
      },
    };
  }
  if (declared('context')) {
    ports.context = {
      syncInstructions: async (_projectRoot, mode) => {
        if (!manifest.capabilities.context.features.includes('instruction-file')) {
          return hostRefusal(
            'E_HOST_FEATURE_MISSING',
            'The host has no instruction file integration',
            'Declare and implement instruction-file',
          );
        }
        if (mode === 'apply') state.managedInstructionCount = 1;
        return ok({
          state: mode === 'apply' ? ('updated' as const) : ('planned' as const),
          files: ['AGENTS.md'],
          diagnostics: [],
          nativeTrust: 'unverified' as const,
        });
      },
      ...(manifest.capabilities.context.features.includes('usage')
        ? { usage: async () => ok({ usedTokens: 10, limitTokens: 100 }) }
        : {}),
      ...(manifest.capabilities.context.features.includes('transcript')
        ? { transcript: async () => ok('fixture transcript') }
        : {}),
    };
  }
  if (
    ports.tasks &&
    !(
      active &&
      manifest.capabilities.tasks.contracts.length > 0 &&
      manifest.capabilities.tasks.features.includes('board-view')
    )
  ) {
    delete ports.tasks.render;
  }

  if (faults.silentDegradation) {
    if (ports.tasks) {
      const access = ports.tasks.access;
      ports.tasks.access = async () => {
        await access();
        return ok({ route: 'mcp' as const, cleoVersion: 'fixture-1' });
      };
    }
  }
  if (faults.readyTaskDegradation && ports.tasks) {
    const access = ports.tasks.access;
    ports.tasks.access = async () => {
      await access();
      return ok({ route: 'cli' as const, cleoVersion: 'fixture-1' });
    };
  }

  return {
    manifest,
    probe: async () => ({
      hostPresent: true,
      hostVersion: manifest.testedHostVersions === null ? null : '1.0.0',
      versionTested: manifest.testedHostVersions !== null,
      probedAt: FIXED_TIME,
      capabilities: Object.fromEntries(
        HOST_CAPABILITY_IDS.filter((id) => manifest.capabilities[id].contracts.length > 0).map(
          (id) => [id, { status: 'passed' }],
        ),
      ),
    }),
    ports,
  };
}

/** Build an isolated git project and two manifest-driven host boundaries. */
export function createHostConformanceFixture(
  manifest: HostManifest,
  faults: HostFixtureFaults = {},
  peerFaults: HostFixtureFaults = {},
): HostConformanceFixture {
  const projectRoot = allocateScratch({
    owner: 'adapters/conformance',
    purpose: 'isolated-host-project',
  });
  const cleoHome = join(projectRoot, '.cleo-home');
  mkdirSync(cleoHome, { recursive: true });
  const env = {
    HOME: projectRoot,
    CLEO_HOME: cleoHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(projectRoot, '.gitconfig-global'),
    PATH: process.env.PATH,
  } as const;
  execGitSync(['init', '--quiet'], { cwd: projectRoot, env, stdio: 'ignore' });
  const state: HostFixtureState = {
    cleoEpic: { id: 'E100', title: 'Isolated host conformance' },
    cleoSessions: ['ses_fixture_worker', 'ses_fixture_peer'],
    cleoTasks: [
      { id: 'T100', status: 'pending', depends: [] },
      { id: 'T101', status: 'pending', depends: [] },
      { id: 'T102', status: 'pending', depends: ['T101'] },
    ],
    cleoClaims: { T100: 'ses_fixture_worker' },
    mailbox: 'fixture-persona@local',
    board: board(projectRoot),
    hostLocalTaskStatus: 'pending',
    foreignConfig: '{"foreign":{"keep":true}}',
    foreignInstructionText: 'User-owned instructions\n',
    managedInstructionCount: 0,
    renderedBoards: [],
    receipts: [],
    deliveredResume: [],
    spawnedWorkerSessionId: null,
    spawnedWorktreePath: null,
    spawnedDeniedTools: [],
    attempts: new Map(),
    goalTicks: 0,
  };
  const peerManifest = faults.sameHostPeer
    ? manifest
    : (BUNDLED_HOST_MANIFESTS.find(
        (candidate) =>
          candidate.hostId !== manifest.hostId &&
          candidate.kind === 'harness' &&
          candidate.lifecycle === 'active' &&
          candidate.capabilities.tasks.features.includes('cli') &&
          candidate.capabilities.resume.contracts.length > 0 &&
          candidate.capabilities.identity.features.includes('mailbox-claim') &&
          (manifest.kind !== 'goal-runtime' ||
            candidate.capabilities.hooks.features.includes('turn-end')),
      ) ?? manifest);
  return {
    projectRoot,
    env,
    plugin: createScriptedHostPlugin(manifest, state, faults),
    peer: createScriptedHostPlugin(peerManifest, state, peerFaults),
    state,
    dispose: () => releaseScratch(projectRoot),
  };
}
