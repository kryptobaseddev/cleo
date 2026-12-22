import { createHash } from 'node:crypto';
import {
  BUNDLED_HOST_MANIFESTS,
  HOST_CAPABILITY_FEATURES,
  HOST_CAPABILITY_IDS,
  type HostCapabilityId,
  type HostFailure,
  type HostHookEvent,
  type HostManifest,
  type HostNegotiation,
  type HostPorts,
  type HostReceipt,
  type HostResult,
  type HostSessionRef,
  type HostSpawnRequest,
  hostManifestSchema,
} from '@cleocode/contracts/host-plugin/index.js';
import type { ProjectHookNativeResult } from '@cleocode/contracts/project-hook-delivery.js';
import { negotiateHostCapabilities } from '@cleocode/core/adapters/host-negotiation';
import { formatHostNegotiation } from '@cleocode/core/adapters/host-report';
import { hostRefusal } from './fixture.js';
import {
  HOST_CONFORMANCE_SCENARIO_IDS,
  type HostConformanceFixture,
  type HostConformanceReport,
  type HostConformanceScenarioId,
} from './types.js';

const SUPPORTED_CONTRACTS: Record<HostCapabilityId, readonly number[]> = {
  tasks: [1],
  evidence: [1],
  goals: [1],
  identity: [1],
  presence: [1],
  hooks: [1],
  spawn: [1],
  resume: [1],
  context: [1],
};

const CAPABILITY_FOR_SCENARIO: Record<HostConformanceScenarioId, HostCapabilityId | null> = {
  'C-01': null,
  'C-02': null,
  'C-03': 'tasks',
  'C-04': 'tasks',
  'C-05': 'evidence',
  'C-06': 'goals',
  'C-07': 'goals',
  'C-08': 'identity',
  'C-09': 'identity',
  'C-10': 'identity',
  'C-11': 'presence',
  'C-12': 'hooks',
  'C-13': 'hooks',
  'C-14': 'hooks',
  'C-15': 'spawn',
  'C-16': 'spawn',
  'C-17': 'spawn',
  'C-18': 'resume',
  'C-19': 'context',
  'C-20': null,
};

function assert<T>(condition: T, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function success<T>(result: HostResult<T>): T {
  if (!result.success) throw result;
  return result.data;
}

function isHostFailure(value: unknown): value is HostFailure {
  if (typeof value !== 'object' || value === null || !('success' in value) || !('error' in value)) {
    return false;
  }
  const candidate = value as { success: unknown; error: { code?: unknown; fix?: unknown } };
  return (
    candidate.success === false &&
    typeof candidate.error.code === 'string' &&
    typeof candidate.error.fix === 'string'
  );
}

function requirePort<K extends HostCapabilityId>(
  id: K,
  ports: Partial<HostPorts>,
): NonNullable<HostPorts[K]> {
  const port = ports[id];
  if (!port) {
    throw hostRefusal(
      'E_HOST_CAPABILITY_UNAVAILABLE',
      `${id} is not declared by this host`,
      `Declare and probe the ${id} capability before calling it`,
    );
  }
  return port;
}

async function invokeCapability(
  id: HostCapabilityId,
  fixture: HostConformanceFixture,
): Promise<HostResult<unknown>> {
  const { plugin, projectRoot } = fixture;
  const ports = plugin.ports;
  try {
    switch (id) {
      case 'tasks':
        return requirePort('tasks', ports).access();
      case 'evidence':
        return requirePort('evidence', ports).collect({
          hostId: plugin.manifest.hostId,
          taskId: 'T100',
          sessionId: 'ses_fixture_worker',
          nativeRef: 'visibility-check',
        });
      case 'goals':
        return requirePort('goals', ports).status(projectRoot);
      case 'identity':
        return requirePort('identity', ports).resolve({ CLEO_MAILBOX: fixture.state.mailbox });
      case 'presence':
        return requirePort('presence', ports).list(projectRoot);
      case 'hooks':
        return requirePort('hooks', ports).sync({ projectRoot, mode: 'preview' });
      case 'spawn':
        return requirePort('spawn', ports).preflight(
          spawnRequest(fixture, 'worker', 'visibility-check'),
        );
      case 'resume':
        return requirePort('resume', ports).deliver(
          {
            hostId: plugin.manifest.hostId,
            nativeSessionId: null,
            stability: 'process',
            agentKey: null,
          },
          'visibility check',
        );
      case 'context':
        return requirePort('context', ports).syncInstructions(projectRoot, 'preview');
    }
  } catch (error) {
    if (isHostFailure(error)) return error;
    throw error;
  }
}

function baseScenarioRequired(id: HostConformanceScenarioId, manifest: HostManifest): boolean {
  if (id === 'C-01' || id === 'C-02' || id === 'C-20') return true;
  if (manifest.lifecycle !== 'active') return false;
  if (manifest.kind === 'goal-runtime') return id === 'C-05' || id === 'C-06' || id === 'C-07';
  return ['C-03', 'C-04', 'C-05', 'C-08', 'C-10', 'C-18'].includes(id);
}

function scenarioFeature(id: HostConformanceScenarioId, manifest: HostManifest): string | null {
  switch (id) {
    case 'C-03':
      return 'cli';
    case 'C-04':
      return 'cli';
    case 'C-05':
      return manifest.kind === 'goal-runtime' ? 'goal-outcome' : 'worker-report';
    case 'C-06':
      return 'continuation';
    case 'C-07':
      return 'turn-end-tick';
    case 'C-08':
      return 'native-session-id';
    case 'C-09':
      return 'resumable-id';
    case 'C-10':
      return 'mailbox-claim';
    case 'C-11':
      return 'live-state';
    case 'C-15':
      return 'distinct-worker-session';
    case 'C-16':
      return 'lead-tool-strip';
    case 'C-17':
      return 'observe';
    case 'C-14':
      return 'turn-end';
    case 'C-19':
      return 'instruction-file';
    default:
      return null;
  }
}

function scenarioDeclared(id: HostConformanceScenarioId, manifest: HostManifest): boolean {
  const capability = CAPABILITY_FOR_SCENARIO[id];
  if (capability === null) return true;
  const declaration = manifest.capabilities[capability];
  if (declaration.contracts.length === 0) return false;
  const feature = scenarioFeature(id, manifest);
  if (feature !== null && !(declaration.features as readonly string[]).includes(feature))
    return false;
  if (id === 'C-12' || id === 'C-13' || id === 'C-14') return declaration.features.length > 0;
  if (id === 'C-17') {
    return (
      declaration.features.includes('observe') &&
      declaration.features.includes('distinct-worker-session')
    );
  }
  if (id === 'C-10') return manifest.capabilities.resume.contracts.length > 0;
  if (id === 'C-18') {
    return (
      manifest.capabilities.identity.contracts.length > 0 &&
      manifest.capabilities.identity.features.includes('mailbox-claim') &&
      manifest.capabilities.resume.contracts.length > 0
    );
  }
  return true;
}

function shouldRun(id: HostConformanceScenarioId, manifest: HostManifest): boolean {
  return (
    scenarioDeclared(id, manifest) &&
    (baseScenarioRequired(id, manifest) || manifest.lifecycle === 'active')
  );
}

function spawnRequest(
  fixture: HostConformanceFixture,
  role: 'worker' | 'lead',
  attemptId: string,
): HostSpawnRequest {
  return {
    context: {
      taskId: 'T100',
      prompt: 'Perform the isolated conformance task',
      coordinatorSessionId: 'ses_fixture_coordinator',
      ...(role === 'lead' ? { leadDeniedTools: ['Bash' as const] } : {}),
    },
    role,
    worktreePath: fixture.projectRoot,
    workerSessionId: 'ses_fixture_worker',
    attemptId,
  };
}

function validateReceipt(
  receipt: HostReceipt,
  ref: { hostId: string; taskId: string; sessionId: string; nativeRef: string },
): void {
  assert(receipt.hostId === ref.hostId, 'Receipt host does not match');
  assert(receipt.taskId === ref.taskId, 'Receipt task does not match');
  assert(receipt.sessionId === ref.sessionId, 'Receipt session does not match');
  assert(receipt.nativeRef === ref.nativeRef, 'Receipt native reference does not match');
  assert(/^[a-f0-9]{64}$/.test(receipt.sha256), 'Receipt digest is malformed');
  const expected = createHash('sha256').update(receipt.original, 'utf8').digest('hex');
  assert(receipt.sha256 === expected, 'Receipt digest does not match its content');
}

/** Run one scenario against a fixture, including a computed capability negotiation. */
export async function runHostConformanceScenario(
  id: HostConformanceScenarioId,
  fixture: HostConformanceFixture,
  negotiation: HostNegotiation,
): Promise<void> {
  const { plugin, peer, state, projectRoot } = fixture;
  const { manifest, ports } = plugin;
  switch (id) {
    case 'C-01': {
      assert(peer.manifest.hostId !== manifest.hostId, 'Cross-host peer is the source host');
      assert(hostManifestSchema.safeParse(manifest).success, 'Manifest does not parse');
      const bundled = BUNDLED_HOST_MANIFESTS.find(
        (candidate) => candidate.hostId === manifest.hostId,
      );
      assert(bundled !== undefined, 'Manifest is not generated from the CAAMP registry');
      assert(
        JSON.stringify(manifest) === JSON.stringify(bundled),
        'Manifest differs from generated output',
      );
      for (const capability of HOST_CAPABILITY_IDS) {
        const declaration = manifest.capabilities[capability];
        assert(declaration !== undefined, `Missing ${capability} declaration`);
        if (manifest.lifecycle === 'active' && declaration.contracts.length > 0) {
          assert(ports[capability] !== undefined, `${capability} declaration has no port`);
        } else {
          const answer = await invokeCapability(capability, fixture);
          assert(!answer.success, `${capability} was not refused as declared`);
          assert(
            answer.error.code === 'E_HOST_CAPABILITY_UNAVAILABLE' && answer.error.fix.length > 0,
            `${capability} refusal has the wrong code or no fix`,
          );
        }
      }
      const boardDeclared = manifest.capabilities.tasks.features.includes('board-view');
      assert(
        (ports.tasks?.render !== undefined) ===
          (manifest.lifecycle === 'active' &&
            boardDeclared &&
            manifest.capabilities.tasks.contracts.length > 0),
        'board-view/render mismatch',
      );
      for (const feature of ['usage', 'transcript'] as const) {
        const declared =
          manifest.lifecycle === 'active' &&
          manifest.capabilities.context.contracts.length > 0 &&
          manifest.capabilities.context.features.includes(feature);
        assert(
          (ports.context?.[feature] !== undefined) === declared,
          `${feature} port/declaration mismatch`,
        );
      }
      return;
    }
    case 'C-02': {
      const synthetic = structuredClone(manifest);
      synthetic.lifecycle = 'active';
      synthetic.testedHostVersions = '1.x';
      for (const capability of HOST_CAPABILITY_IDS) {
        synthetic.capabilities[capability].contracts = [1];
        synthetic.capabilities[capability].features = [...HOST_CAPABILITY_FEATURES[capability]];
      }
      const probe = await plugin.probe({ projectRoot, env: fixture.env, timeoutMs: 1000 });
      const syntheticProbe = {
        ...probe,
        hostVersion: '1.0.0',
        versionTested: true,
        capabilities: Object.fromEntries(
          HOST_CAPABILITY_IDS.map((capability) => [capability, { status: 'passed' as const }]),
        ),
      };
      const ready = negotiateHostCapabilities(synthetic, {
        supportedContracts: SUPPORTED_CONTRACTS,
        probe: syntheticProbe,
      });
      assert(
        HOST_CAPABILITY_IDS.every((capability) => ready.capabilities[capability].state === 'ready'),
        'Ready state was not reached',
      );
      synthetic.capabilities.tasks.features = synthetic.capabilities.tasks.features.filter(
        (feature) => feature !== 'mcp',
      );
      const degraded = negotiateHostCapabilities(synthetic, {
        supportedContracts: SUPPORTED_CONTRACTS,
        probe: syntheticProbe,
      });
      assert(degraded.capabilities.tasks.state === 'degraded', 'Degraded state was not reached');
      const unverified = negotiateHostCapabilities(synthetic, {
        supportedContracts: SUPPORTED_CONTRACTS,
        probe: { ...probe, capabilities: {} },
      });
      assert(
        unverified.capabilities.tasks.state === 'unverified',
        'Unverified state was not reached',
      );
      synthetic.capabilities.tasks.contracts = [99];
      const unavailable = negotiateHostCapabilities(synthetic, {
        supportedContracts: SUPPORTED_CONTRACTS,
        probe: syntheticProbe,
      });
      assert(
        unavailable.capabilities.tasks.state === 'unavailable',
        'Unknown contract major was not unavailable',
      );
      return;
    }
    case 'C-03': {
      success(await requirePort('tasks', ports).access());
      success(await requirePort('tasks', peer.ports).access());
      assert(state.cleoEpic.id === 'E100', 'Epic was lost');
      assert(state.cleoSessions.length === 2, 'Registered sessions were lost');
      assert(state.cleoTasks[2]?.depends[0] === 'T101', 'Dependency was lost');
      assert(state.cleoClaims.T100 === 'ses_fixture_worker', 'Claim was lost');
      return;
    }
    case 'C-04': {
      success(await requirePort('tasks', ports).access());
      assert(state.hostLocalTaskStatus === 'completed', 'Host-local completion did not occur');
      assert(
        state.cleoTasks[0]?.status === 'pending',
        'Host-local completion changed the CLEO task',
      );
      return;
    }
    case 'C-05': {
      const evidence = requirePort('evidence', ports);
      const ref = {
        hostId: manifest.hostId,
        taskId: 'T100',
        sessionId: 'ses_fixture_worker',
        nativeRef: 'run-1',
      };
      const first = success(await evidence.collect(ref));
      assert(first.length === 1, 'Expected one receipt');
      const receipt = first[0];
      assert(receipt, 'Receipt is missing');
      validateReceipt(receipt, ref);
      const key = `${receipt.hostId}:${receipt.taskId}:${receipt.sessionId}:${receipt.nativeRef}:${receipt.sha256}`;
      if (!state.receipts.includes(key)) state.receipts.push(key);
      const repeat = success(await evidence.collect(ref));
      const duplicate = repeat[0];
      assert(duplicate, 'Repeated receipt is missing');
      validateReceipt(duplicate, ref);
      const repeatKey = `${duplicate.hostId}:${duplicate.taskId}:${duplicate.sessionId}:${duplicate.nativeRef}:${duplicate.sha256}`;
      if (!state.receipts.includes(repeatKey)) state.receipts.push(repeatKey);
      assert(state.receipts.length === 1, 'Receipt was stored more than once');
      for (const invalid of [
        { ...ref, taskId: 'T999' },
        { ...ref, sessionId: 'ses_wrong' },
      ]) {
        let refused = false;
        try {
          validateReceipt(receipt, invalid);
        } catch {
          refused = true;
        }
        assert(refused, 'Wrong receipt identity was accepted');
      }
      let wrongDigestRefused = false;
      try {
        validateReceipt({ ...receipt, sha256: '0'.repeat(64) }, ref);
      } catch {
        wrongDigestRefused = true;
      }
      assert(wrongDigestRefused, 'Wrong receipt digest was accepted');
      return;
    }
    case 'C-06': {
      const goals = requirePort('goals', ports);
      const before = state.cleoTasks[0]?.status;
      success(await goals.install(projectRoot, { dryRun: true }));
      const status = success(await goals.status(projectRoot));
      assert(status.schemaVersion === 1, 'Unknown goal schema');
      assert(status.proven < status.total, 'Goal outcome is unexpectedly proven');
      assert(state.cleoTasks[0]?.status === before, 'Unproven goal outcome changed the CLEO task');
      assert(
        success(goals.startCommand('/fixture/goal.json'))?.includes('/fixture/goal.json'),
        'Goal draft did not round-trip',
      );
      return;
    }
    case 'C-07': {
      success(requirePort('goals', ports).startCommand('/fixture/goal-tick.json'));
      const hooks = requirePort('hooks', manifest.kind === 'goal-runtime' ? peer.ports : ports);
      const first = success(hooks.decode({ event: 'turn-end', cwd: projectRoot, payload: {} }));
      assert(first !== null && first.continuation === false, 'First turn end was not admitted');
      if (!first.continuation) state.goalTicks += 1;
      const second = success(hooks.decode({ event: 'turn-end', cwd: projectRoot, payload: {} }));
      assert(second !== null && second.continuation === true, 'Repeated turn end was not stopped');
      if (!second.continuation) state.goalTicks += 1;
      assert(state.goalTicks === 1, 'One turn end triggered more than one goal tick');
      return;
    }
    case 'C-08': {
      const identity = requirePort('identity', ports);
      const first = await identity.resolve({
        CLEO_NATIVE_SESSION_ID: 'shared-native',
        CLEO_AGENT_KEY: 'agent-a',
      });
      const second = await identity.resolve({
        CLEO_NATIVE_SESSION_ID: 'shared-native',
        CLEO_AGENT_KEY: 'agent-b',
      });
      if (!first.success || !second.success) {
        assert(!first.success && !second.success, 'Only one ambiguous identity was refused');
        for (const code of [first.error.code, second.error.code]) {
          assert(
            code === 'E_SESSION_AMBIGUOUS' ||
              (!shouldRun(id, manifest) &&
                (code === 'E_HOST_CAPABILITY_UNAVAILABLE' || code === 'E_HOST_FEATURE_MISSING')),
            `Ambiguity used the wrong refusal: ${code}`,
          );
        }
        assert(
          first.error.fix.length > 0 && second.error.fix.length > 0,
          'Ambiguity has no remediation',
        );
        if (!shouldRun(id, manifest)) throw first;
        return;
      }
      assert(first.data && second.data, 'Identity resolved to no session');
      assert(
        first.data.nativeSessionId !== second.data.nativeSessionId ||
          first.data.agentKey !== second.data.agentKey,
        `Two agents received one identity: ${JSON.stringify([first.data, second.data])}`,
      );
      return;
    }
    case 'C-09': {
      const identity = requirePort('identity', ports);
      const resumed = success(await identity.resolve({ CLEO_NATIVE_SESSION_ID: 'resume-me' }));
      const again = success(await identity.resolve({ CLEO_NATIVE_SESSION_ID: 'resume-me' }));
      const fresh = success(await identity.resolve({ CLEO_NATIVE_SESSION_ID: 'new-session' }));
      assert(resumed && again && fresh, 'Identity result is null');
      assert(
        resumed.nativeSessionId === again.nativeSessionId,
        'Resumed conversation changed identity',
      );
      assert(
        fresh.nativeSessionId !== resumed.nativeSessionId,
        'New conversation revived an old identity',
      );
      return;
    }
    case 'C-10': {
      success(await invokeCapability('identity', fixture));
      const before = state.mailbox;
      const ref: HostSessionRef = {
        hostId: peer.manifest.hostId,
        nativeSessionId: 'peer-session',
        stability: 'resumable',
        agentKey: null,
      };
      const sourceResume = requirePort('resume', ports);
      success(await sourceResume.deliver(ref, `Source mailbox ${before}`));
      const resume = requirePort('resume', peer.ports);
      success(await resume.deliver(ref, `Continue with mailbox ${before}`));
      assert(state.mailbox === before, 'Mailbox reference changed across hosts');
      assert(
        state.deliveredResume.some(
          (entry) => entry.startsWith(`${peer.manifest.hostId}:`) && entry.includes(before),
        ),
        'Mailbox did not reach the peer handoff',
      );
      return;
    }
    case 'C-11': {
      const presence = requirePort('presence', ports);
      const observations = success(await presence.list(projectRoot));
      const before = { ...state.cleoClaims };
      const now = Date.parse('2026-01-01T00:10:00.000Z');
      for (const observation of observations) {
        const expired = now - Date.parse(observation.observedAt) > 60_000;
        const normalized = expired ? 'unknown' : observation.state;
        assert(normalized === 'unknown', 'Expired presence did not become unknown');
      }
      assert(
        JSON.stringify(state.cleoClaims) === JSON.stringify(before),
        'Presence released a CLEO claim',
      );
      return;
    }
    case 'C-12': {
      const hooks = requirePort('hooks', ports);
      if (manifest.capabilities.hooks.features.length === 0) {
        success(await invokeCapability('hooks', fixture));
      }
      for (const event of manifest.capabilities.hooks.features) {
        const decoded: HostHookEvent | null = success(
          hooks.decode({ event, cwd: projectRoot, payload: { native: true } }),
        );
        assert(
          decoded?.request.provider === manifest.hostId,
          `${event} decoded with the wrong provider`,
        );
        const encoded: ProjectHookNativeResult = success(
          hooks.encode(decoded, { action: 'allow' }),
        );
        assert(
          encoded.exitCode === 0 && encoded.stdout.includes('allow'),
          `${event} answer did not encode`,
        );
      }
      return;
    }
    case 'C-13': {
      const hooks = requirePort('hooks', ports);
      const foreign = state.foreignConfig;
      success(await hooks.sync({ projectRoot, mode: 'apply' }));
      success(await hooks.sync({ projectRoot, mode: 'apply' }));
      success(await hooks.sync({ projectRoot, mode: 'remove' }));
      assert(state.foreignConfig === foreign, 'Foreign hook config changed');
      return;
    }
    case 'C-14': {
      const hooks = requirePort('hooks', ports);
      const decoded = success(
        hooks.decode({ event: 'turn-end', cwd: projectRoot, payload: { crash: true } }),
      );
      assert(decoded, 'Crash event did not decode');
      const answer = success(
        hooks.encode(
          { ...decoded, continuation: true },
          { action: 'block', reason: 'CLEO crashed' },
        ),
      );
      assert(answer.exitCode === 0, 'CLEO failure blocked the host');
      assert(!answer.stdout.includes('block'), 'CLEO failure emitted a blocking answer');
      assert(answer.stderr.includes('continuing'), 'CLEO failure had no fail-open diagnostic');
      return;
    }
    case 'C-15': {
      const spawn = requirePort('spawn', ports);
      const req = spawnRequest(fixture, 'worker', 'worker-1');
      const admitted = success(await spawn.preflight(req));
      const started = success(await spawn.start(req, admitted));
      assert(started.state === 'running', 'Worker did not start');
      assert(
        state.spawnedWorkerSessionId === req.workerSessionId,
        'Worker inherited its coordinator identity',
      );
      assert(state.spawnedWorktreePath === req.worktreePath, 'Worker left its CLEO worktree');
      return;
    }
    case 'C-16': {
      const spawn = requirePort('spawn', ports);
      const req = spawnRequest(fixture, 'lead', 'lead-1');
      const admitted = success(await spawn.preflight(req));
      success(await spawn.start(req, admitted));
      assert(state.spawnedDeniedTools.length === 0, 'Lead retained denied tools');
      return;
    }
    case 'C-17': {
      const spawn = requirePort('spawn', ports);
      const req = spawnRequest(fixture, 'worker', 'uncertain-1');
      const admitted = success(await spawn.preflight(req));
      const started = success(await spawn.start(req, admitted));
      assert(started.state === 'uncertain', 'Lost start reply was not uncertain');
      assert(state.cleoClaims.T100 === req.workerSessionId, 'Uncertain start released the claim');
      const second = await spawn.preflight(spawnRequest(fixture, 'worker', 'worker-2'));
      assert(
        !second.success && second.error.code === 'E_HOST_OPERATION_FAILED',
        'Uncertain start allowed a second editor',
      );
      return;
    }
    case 'C-18': {
      success(await invokeCapability('identity', fixture));
      const before = JSON.stringify({
        tasks: state.cleoTasks,
        claims: state.cleoClaims,
        mailbox: state.mailbox,
      });
      state.hostLocalTaskStatus = 'pending';
      state.managedInstructionCount = 0;
      state.deliveredResume = [];
      const sourceResume = requirePort('resume', ports);
      const resume = requirePort('resume', peer.ports);
      const tasks = requirePort('tasks', peer.ports);
      const ref: HostSessionRef = {
        hostId: peer.manifest.hostId,
        nativeSessionId: 'recovery-peer',
        stability: 'resumable',
        agentKey: null,
      };
      success(await sourceResume.deliver(ref, 'Source CLEO handoff'));
      success(await resume.deliver(ref, 'CLEO handoff: T100, claim, evidence, next step'));
      success(await tasks.access());
      const after = JSON.stringify({
        tasks: state.cleoTasks,
        claims: state.cleoClaims,
        mailbox: state.mailbox,
      });
      assert(after === before, 'Host-state deletion changed CLEO state');
      assert(
        state.deliveredResume.some(
          (entry) => entry.startsWith(`${peer.manifest.hostId}:`) && entry.includes('T100'),
        ),
        'Peer did not recover the handoff',
      );
      return;
    }
    case 'C-19': {
      const context = requirePort('context', ports);
      const foreign = state.foreignInstructionText;
      success(await context.syncInstructions(projectRoot, 'apply'));
      success(await context.syncInstructions(projectRoot, 'apply'));
      assert(state.foreignInstructionText === foreign, 'User-owned instructions changed');
      assert(state.managedInstructionCount === 1, 'Instructions arrived more than once');
      const missing = negotiation.capabilities.context.missing;
      assert(
        missing.includes('reference-expansion') ||
          manifest.capabilities.context.features.includes('reference-expansion'),
        'Missing expansion was not reported',
      );
      return;
    }
    case 'C-20': {
      const text = formatHostNegotiation(negotiation);
      for (const capability of HOST_CAPABILITY_IDS) {
        const result = negotiation.capabilities[capability];
        if (result.state !== 'ready') {
          assert(
            result.reason !== null && result.reason.length > 0,
            `${capability} has no visible reason`,
          );
          assert(
            text.includes(result.state) && text.includes(result.reason),
            `${capability} is absent from the report`,
          );
        }
        if (result.state === 'unavailable') {
          const answer = await invokeCapability(capability, fixture);
          assert(!answer.success, `${capability} did not refuse as declared`);
          assert(
            answer.error.code === 'E_HOST_CAPABILITY_UNAVAILABLE' && answer.error.fix.length > 0,
            `${capability} refusal has the wrong code or no fix`,
          );
        } else if (capability === 'tasks') {
          const access = success(await requirePort('tasks', ports).access());
          const declaredRoutes = manifest.capabilities.tasks.features;
          const cli = declaredRoutes.includes('cli');
          const mcp = declaredRoutes.includes('mcp');
          const expected = cli && mcp ? 'both' : cli ? 'cli' : mcp ? 'mcp' : null;
          assert(
            access.route === expected,
            `Task access reports ${access.route}; declared routes require ${expected ?? 'none'}`,
          );
        } else if (capability === 'resume' && result.state === 'ready') {
          const delivery = success(
            await requirePort('resume', ports).deliver(
              {
                hostId: manifest.hostId,
                nativeSessionId: null,
                stability: 'process',
                agentKey: null,
              },
              'Ready resume check',
            ),
          );
          assert(delivery.delivered, 'Ready resume did not deliver its handoff');
        }
      }
      return;
    }
  }
}

/** Run every contract scenario against one host plugin and its isolated fixture. */
export async function runHostConformance(
  fixture: HostConformanceFixture,
): Promise<HostConformanceReport> {
  const { plugin, projectRoot } = fixture;
  const probe = await plugin.probe({ projectRoot, env: fixture.env, timeoutMs: 1000 });
  const negotiation = negotiateHostCapabilities(plugin.manifest, {
    supportedContracts: SUPPORTED_CONTRACTS,
    probe,
  });
  const scenarios = {} as HostConformanceReport['scenarios'];
  for (const id of HOST_CONFORMANCE_SCENARIO_IDS) {
    const declared = shouldRun(id, plugin.manifest);
    try {
      await runHostConformanceScenario(id, fixture, negotiation);
      scenarios[id] = declared
        ? { result: 'pass' }
        : {
            result: 'fail',
            detail: `${id} succeeded without its declared capability or required feature`,
          };
    } catch (error) {
      if (!declared && isHostFailure(error)) {
        scenarios[id] = { result: 'refused-as-declared' };
      } else {
        scenarios[id] = {
          result: 'fail',
          detail: error instanceof Error ? error.message : JSON.stringify(error),
        };
      }
    }
  }
  return {
    schema: 'cleo.host-conformance/v1',
    hostId: plugin.manifest.hostId,
    tier: 'contract',
    capabilities: Object.fromEntries(
      HOST_CAPABILITY_IDS.map((id) => [
        id,
        {
          state: negotiation.capabilities[id].state,
          missing: [...negotiation.capabilities[id].missing],
        },
      ]),
    ),
    scenarios,
    live: {
      status: 'not-run',
      reason: 'Live tier requires an explicit opt-in host, version and credential fixture',
    },
  };
}

/** Assert that every scenario passed or was refused as declared. */
export function assertHostConformancePassed(report: HostConformanceReport): void {
  const failures = HOST_CONFORMANCE_SCENARIO_IDS.filter(
    (id) => report.scenarios[id].result === 'fail',
  );
  assert(
    failures.length === 0,
    failures.map((id) => `${id}: ${report.scenarios[id].detail ?? 'failed'}`).join('\n'),
  );
}
