#!/usr/bin/env node
/**
 * Reproducible AgentMBX CLI baseline and pooled-RPC comparison against isolated, leased local stores.
 * RPC covers send, inbox, and status; replay, stable-ID reads, acknowledgement, and restart stay on the CLI.
 *
 * @task T15333
 * @task T15334
 * @task T16155
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { arch, cpus, platform, tmpdir, totalmem } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const SCHEMA = 'cleo.agentmbx-baseline/v1';
const FIXTURE_AGENTMBX_VERSION = '0.5.92';
const RPC_FIXTURE_AGENTMBX_VERSION = '0.5.99';
const SCRIPT_PATH = fileURLToPath(import.meta.url);

/** Resolve the fixture version without changing the checked-in defaults. */
export function agentMbxFixtureVersion(useRpc) {
  return (
    process.env.AGENTMBX_FIXTURE_VERSION ||
    (useRpc ? RPC_FIXTURE_AGENTMBX_VERSION : FIXTURE_AGENTMBX_VERSION)
  );
}
const ROUND = (n) => Math.round(n * 1000) / 1000;
const trace = (message) => {
  if (process.env.AGENTMBX_BENCH_TRACE === '1')
    process.stderr.write(`[agentmbx-bench] ${message}\n`);
};

/** Build an isolated subprocess environment that never inherits live HOME/XDG/MBX paths or harness config. */
export function isolatedEnv(baseHome, mbxHome, extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.MBX_HOME;
  delete env.MBX_AGENT;
  delete env.MBX_SESSION;
  delete env.AGENTMBX_DEV;
  return {
    ...env,
    HOME: baseHome,
    XDG_CONFIG_HOME: join(baseHome, '.config'),
    XDG_DATA_HOME: join(baseHome, '.local', 'share'),
    XDG_STATE_HOME: join(baseHome, '.local', 'state'),
    XDG_CACHE_HOME: join(baseHome, '.cache'),
    MBX_MCP_RELAY: '0',
    MBX_NO_DESKTOP: '1',
    MBX_CHANNEL: '0',
    MBX_SESSION_SOCKET: '0',
    ...(mbxHome ? { MBX_HOME: mbxHome } : {}),
    ...extra,
  };
}

/** Compute the deterministic SHA-256 digest of a report excluding provenance.artifactSha256. */
export function computeArtifactSha256(report) {
  const { provenance, ...rest } = report ?? {};
  const { artifactSha256: _ignored, ...provenanceWithoutHash } = provenance ?? {};
  return createHash('sha256')
    .update(JSON.stringify({ ...rest, provenance: provenanceWithoutHash }))
    .digest('hex');
}

/** Percentile of ascending samples using linear interpolation. */
export function percentile(sorted, p) {
  if (!sorted.length) throw new Error('a percentile needs at least one sample');
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

/** Latency and throughput summary; input order is retained in the returned samples. */
export function summarize(samples, itemCount = samples.length) {
  if (!samples.length) throw new Error('benchmark samples need at least one finite number');
  if (samples.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error('benchmark samples must be non-negative finite numbers');
  }
  if (!Number.isSafeInteger(itemCount) || itemCount < 1) {
    throw new Error('benchmark item count must be a positive integer');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, n) => sum + n, 0);
  return {
    count: samples.length,
    p50Ms: ROUND(percentile(sorted, 0.5)),
    p95Ms: ROUND(percentile(sorted, 0.95)),
    p99Ms: ROUND(percentile(sorted, 0.99)),
    meanMs: ROUND(totalMs / samples.length),
    messagesPerSecond: ROUND((itemCount * 1000) / totalMs),
    samplesMs: samples.map(ROUND),
  };
}

/** Count exact cl100k tokens per page, parallelizing large replays without joining page boundaries. */
export async function countCl100kTokens(texts) {
  const encoding = await import('js-tiktoken').then((module) => module.getEncoding('cl100k_base'));
  if (texts.length < 4) return texts.map((text) => encoding.encode(text).length);
  const size = Math.ceil(texts.length / 4);
  const chunks = Array.from({ length: 4 }, (_, index) =>
    texts.slice(index * size, (index + 1) * size),
  ).filter((chunk) => chunk.length > 0);
  const counts = await Promise.all(
    chunks.map(
      (chunk) =>
        new Promise((resolveCounts, reject) => {
          const worker = new Worker(SCRIPT_PATH, {
            workerData: { tokenCounter: true, texts: chunk },
          });
          worker.once('message', resolveCounts);
          worker.once('error', reject);
          worker.once('exit', (code) => {
            if (code !== 0) reject(new Error(`token counter worker exited ${code}`));
          });
        }),
    ),
  );
  return counts.flat();
}

/** Compare identical workloads without hiding an empty or invalid candidate. */
export function compareScenarios(baseline, candidate, { allowTransportChange = false } = {}) {
  for (const report of [baseline, candidate]) {
    if (report.valid !== true || report.schema !== SCHEMA) {
      throw new Error('both reports must be valid cleo.agentmbx-baseline/v1 results');
    }
  }
  for (const report of [baseline, candidate]) {
    if (
      typeof report.transport !== 'string' ||
      !report.transport.trim() ||
      report.transport !== report.configuration?.transport
    ) {
      throw new Error('both reports must declare a consistent transport');
    }
  }
  if (!allowTransportChange && baseline.transport !== candidate.transport) {
    throw new Error(
      `cannot compare across transports (${baseline.transport} vs ${candidate.transport})`,
    );
  }
  const workload = (report) => {
    const { transport, runs, payloadBytes, backlog, history, concurrency, warmupRuns, durability } =
      report.configuration ?? {};
    return {
      ...(allowTransportChange
        ? {}
        : { transport: report.transport, configurationTransport: transport }),
      runs,
      payloadBytes,
      backlog,
      history,
      concurrency,
      warmupRuns,
      durability,
      notifyConnectorPath: report.environment?.notifyConnectorPath,
    };
  };
  const hardware = (report) => {
    const { node, platform, arch, cpu, totalMemoryBytes } = report.environment ?? {};
    return { node, platform, arch, cpu, totalMemoryBytes };
  };
  if (JSON.stringify(workload(baseline)) !== JSON.stringify(workload(candidate))) {
    throw new Error('baseline and candidate workloads differ');
  }
  if (JSON.stringify(hardware(baseline)) !== JSON.stringify(hardware(candidate))) {
    throw new Error('baseline and candidate hardware/runtime differ');
  }
  for (const report of [baseline, candidate]) validateCoverage(report);
  const names = new Set([
    ...Object.keys(baseline.scenarios ?? {}),
    ...Object.keys(candidate.scenarios ?? {}),
  ]);
  if (names.size === 0) throw new Error('reports contain no scenarios');
  const comparisons = {};
  for (const name of names) {
    const beforeScenario = baseline.scenarios?.[name];
    const afterScenario = candidate.scenarios?.[name];
    const before = beforeScenario?.latency;
    const after = afterScenario?.latency;
    if (!before || !after || before.count !== after.count) {
      throw new Error(`scenario ${name} is missing or has a different sample count`);
    }
    if (beforeScenario.warmupRunsExecuted !== afterScenario.warmupRunsExecuted) {
      throw new Error(`scenario ${name} warmup counts differ`);
    }
    const scenarioPath = (scenario) => ({
      retryScope: scenario.counters?.retryScope ?? null,
      notifyConnectorPath: scenario.counters?.notifyConnectorPath ?? null,
      notifyRecipientCheck: scenario.counters?.notifyRecipientCheck ?? null,
      tokenizer: scenario.resources?.tokenizer ?? null,
    });
    if (
      JSON.stringify(scenarioPath(beforeScenario)) !== JSON.stringify(scenarioPath(afterScenario))
    ) {
      throw new Error(`scenario ${name} measured path differs`);
    }
    if (before.p95Ms <= 0 || after.p95Ms <= 0) {
      throw new Error(`scenario ${name} has a non-positive p95`);
    }
    comparisons[name] = {
      baselineTransport: beforeScenario.transport ?? 'cli',
      candidateTransport: afterScenario.transport ?? 'cli',
      baselineP95Ms: before.p95Ms,
      candidateP95Ms: after.p95Ms,
      p95Speedup: Math.round((before.p95Ms / after.p95Ms) * 1000) / 1000,
      baselineP50Ms: before.p50Ms,
      candidateP50Ms: after.p50Ms,
    };
  }
  return comparisons;
}

/** Verify every expected stable ID and exact body exactly once across replay. */
export function auditReplay(messages, expectedBodies) {
  const seen = new Set();
  for (const message of messages) {
    if (typeof message.id !== 'string' || !expectedBodies.has(message.id)) {
      throw new Error(
        `replay returned unknown or omitted message ${message.id ?? 'without an id'}`,
      );
    }
    if (seen.has(message.id)) throw new Error(`replay duplicated ${message.id}`);
    if (message.body !== expectedBodies.get(message.id)) {
      throw new Error(`replay changed required content for ${message.id}`);
    }
    seen.add(message.id);
  }
  const missing = [...expectedBodies.keys()].filter((id) => !seen.has(id));
  if (missing.length)
    throw new Error(`replay dropped ${missing.length} message(s), starting with ${missing[0]}`);
  return { stableIdsVerified: seen.size, exactBodiesVerified: seen.size };
}

const REQUIRED_SCENARIOS = [
  'local-direct-cli',
  'local-group-cli',
  'inbox-1k-unread-cli',
  'status-1k-unread-cli',
  'replay-10k-history-cli',
  'ack-cli',
  'restart-recovery-cli',
];

function assertSummary(name, actual, count, itemCount = count) {
  if (!actual || !Array.isArray(actual.samplesMs)) {
    throw new Error(`${name} is missing its retained summary samples`);
  }
  const expected = summarize(actual.samplesMs, itemCount);
  if (actual.count !== count || count !== actual.samplesMs.length) {
    throw new Error(`${name} has an invalid expected sample count`);
  }
  for (const key of ['p50Ms', 'p95Ms', 'p99Ms', 'meanMs']) {
    if (!Number.isFinite(actual[key]) || !Number.isFinite(expected[key])) {
      throw new Error(`${name} ${key} is not finite`);
    }
    if (Math.abs(actual[key] - expected[key]) > 0.0010001) {
      throw new Error(`${name} ${key} does not match its retained samples`);
    }
  }
  const throughputTolerance = Math.max(0.0010001, expected.messagesPerSecond * 0.001);
  if (
    !Number.isFinite(actual.messagesPerSecond) ||
    Math.abs(actual.messagesPerSecond - expected.messagesPerSecond) > throughputTolerance
  ) {
    throw new Error(`${name} messagesPerSecond does not match its retained samples`);
  }
}

function validateLatency(name, scenario, runs, warmupRuns) {
  const latency = scenario?.latency;
  const isReplay = name === 'replay-10k-history-cli';
  const isSingleShot = name === 'ack-cli' || name === 'restart-recovery-cli';
  const count = isReplay ? latency?.samplesMs?.length : isSingleShot ? 1 : runs;
  const expectedWarmup = isSingleShot ? 0 : warmupRuns;
  if (
    scenario?.warmupRunsExecuted !== expectedWarmup ||
    !Array.isArray(scenario?.warmupSamplesMs) ||
    scenario.warmupSamplesMs.length !== expectedWarmup
  ) {
    throw new Error(`${name} lacks valid executed warm-up evidence`);
  }
  for (let i = 0; i < expectedWarmup; i += 1) {
    const sample = scenario.warmupSamplesMs[i];
    if (!Object.hasOwn(scenario.warmupSamplesMs, i) || !Number.isFinite(sample) || sample < 0) {
      throw new Error(`${name} lacks valid executed warm-up evidence`);
    }
  }
  let latencyItemCount = count;
  let steadyItemCount = count > 1 ? count - 1 : 0;
  if (isReplay) {
    const totalMessages = scenario?.counters?.replayMessages;
    const firstPageMessages = scenario?.counters?.firstPageMessages;
    if (
      !Number.isSafeInteger(totalMessages) ||
      totalMessages < 1 ||
      !Number.isSafeInteger(firstPageMessages) ||
      firstPageMessages < 1 ||
      (count === 1 ? firstPageMessages !== totalMessages : firstPageMessages >= totalMessages)
    ) {
      throw new Error('replay lacks valid message-count throughput evidence');
    }
    latencyItemCount = totalMessages;
    steadyItemCount = totalMessages - firstPageMessages;
  }
  assertSummary(name, latency, count, latencyItemCount);
  if (isReplay && count < Math.ceil(scenario.counters.replayMessages / 50)) {
    throw new Error('replay has fewer page samples than its retained messages require');
  }
  const expectedColdStart = expectedWarmup > 0 ? scenario.warmupSamplesMs[0] : latency.samplesMs[0];
  if (
    !Number.isFinite(scenario.coldStartMs) ||
    !Number.isFinite(expectedColdStart) ||
    Math.abs(scenario.coldStartMs - expectedColdStart) > 0.0010001
  ) {
    throw new Error(`${name} cold start is not finite or does not match its first sample`);
  }
  const steady = latency.samplesMs.length > 1 ? latency.samplesMs.slice(1) : null;
  if ((scenario.steadyState === null) !== (steady === null)) {
    throw new Error(`${name} has an invalid steady-state contract`);
  }
  if (steady) {
    assertSummary(`${name} steady state`, scenario.steadyState, steady.length, steadyItemCount);
    if (JSON.stringify(scenario.steadyState.samplesMs) !== JSON.stringify(steady)) {
      throw new Error(`${name} steady-state samples do not align with the retained samples`);
    }
  }
}

function validateCoverage(report) {
  const configuration = report.configuration ?? {};
  for (const key of ['runs', 'payloadBytes', 'backlog', 'history', 'concurrency', 'warmupRuns']) {
    if (!Number.isSafeInteger(configuration[key]) || configuration[key] < 1) {
      throw new Error(`configuration ${key} is not a positive integer`);
    }
  }
  if (configuration.history < configuration.backlog) throw new Error('invalid history/backlog');
  if (
    typeof report.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(report.createdAt)) ||
    typeof report.transport !== 'string' ||
    report.transport !== configuration.transport ||
    !Object.hasOwn(configuration, 'out') ||
    !(typeof configuration.out === 'string' || configuration.out === null) ||
    !(
      configuration.compare === undefined ||
      typeof configuration.compare === 'string' ||
      configuration.compare === null
    )
  ) {
    throw new Error('report creation, transport, and output metadata are required');
  }
  if (typeof configuration.durability !== 'string' || !configuration.durability.trim()) {
    throw new Error('configuration durability is required');
  }
  for (const key of ['node', 'platform', 'arch', 'cpu']) {
    if (typeof report.environment?.[key] !== 'string' || !report.environment[key].trim()) {
      throw new Error(`environment ${key} is required`);
    }
  }
  if (
    !Number.isSafeInteger(report.environment?.totalMemoryBytes) ||
    report.environment.totalMemoryBytes <= 0
  ) {
    throw new Error('environment totalMemoryBytes must be a positive integer');
  }
  const environment = report.environment ?? {};
  if (
    !/^[0-9a-f]{40}$/.test(environment.cleoSha ?? '') ||
    typeof environment.agentmbxVersion !== 'string' ||
    !environment.agentmbxVersion ||
    environment.fixtureApiVersion !== environment.agentmbxVersion ||
    !/^[0-9a-f]{64}$/.test(environment.agentmbxPackageJsonSha256 ?? '') ||
    !/^[0-9a-f]{64}$/.test(environment.agentmbxMeasuredTreeSha256 ?? '') ||
    !['npm-package', 'git-checkout'].includes(environment.agentmbxSource) ||
    !Object.hasOwn(environment, 'agentmbxSha') ||
    !(environment.agentmbxSha === null || /^[0-9a-f]{40}$/.test(environment.agentmbxSha)) ||
    !Object.hasOwn(environment, 'agentmbxRegistryIntegrity') ||
    !(
      environment.agentmbxRegistryIntegrity === null ||
      typeof environment.agentmbxRegistryIntegrity === 'string'
    ) ||
    !Object.hasOwn(environment, 'agentmbxRegistryShasum') ||
    !(
      environment.agentmbxRegistryShasum === null ||
      typeof environment.agentmbxRegistryShasum === 'string'
    )
  ) {
    throw new Error('AgentMBX/CLEO provenance metadata is incomplete');
  }
  if (environment.agentmbxSource === 'git-checkout' && environment.agentmbxSha === null) {
    throw new Error('a git checkout must record its AgentMBX HEAD');
  }
  if (
    environment.agentmbxSource === 'npm-package' &&
    typeof environment.agentmbxRegistryIntegrity !== 'string' &&
    typeof environment.agentmbxRegistryShasum !== 'string'
  ) {
    throw new Error('the npm fixture needs registry integrity or shasum');
  }
  const provenance = report.provenance;
  if (
    !provenance ||
    typeof provenance !== 'object' ||
    typeof provenance.command !== 'string' ||
    !provenance.command.trim() ||
    provenance.commit !== environment.cleoSha ||
    provenance.runtime !== `${environment.node} (${environment.platform} ${environment.arch})` ||
    provenance.hardware !== `${environment.cpu} (${environment.totalMemoryBytes} bytes RAM)` ||
    !Object.hasOwn(provenance, 'governorClass') ||
    !(
      provenance.governorClass === null ||
      (typeof provenance.governorClass === 'string' && provenance.governorClass.trim().length > 0)
    ) ||
    !Object.hasOwn(provenance, 'receiptId') ||
    !(
      provenance.receiptId === null ||
      (typeof provenance.receiptId === 'string' && provenance.receiptId.trim().length > 0)
    ) ||
    !/^[0-9a-f]{64}$/.test(provenance.artifactSha256 ?? '')
  ) {
    throw new Error('baseline provenance metadata is incomplete');
  }
  if (provenance.artifactSha256 !== computeArtifactSha256(report)) {
    throw new Error('baseline provenance artifactSha256 does not match report contents');
  }
  if (typeof report.unmeasured?.childCpu !== 'string' || !report.unmeasured.childCpu.trim()) {
    throw new Error('unmeasured child CPU disclosure is required');
  }
  for (const name of REQUIRED_SCENARIOS) {
    if (!report.scenarios?.[name]) throw new Error(`missing required scenario ${name}`);
  }
  for (const [name, scenario] of Object.entries(report.scenarios ?? {})) {
    validateLatency(name, scenario, configuration.runs, configuration.warmupRuns);
    const counters = scenario?.counters ?? {};
    if (name.endsWith('-direct-cli') || name.endsWith('-group-cli')) {
      const recipients = name.endsWith('-group-cli') ? 2 : 1;
      if (typeof counters.retryScope !== 'string' || !counters.retryScope.trim()) {
        throw new Error(`${name} lacks retry-scope evidence`);
      }
      for (const [resource, allowZero] of [
        ['harnessCpuMs', true],
        ['harnessMaxRssBytes', false],
        ['storeBytes', true],
        ['walBytes', true],
      ]) {
        const value = scenario.resources?.[resource];
        if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
          throw new Error(`${name} lacks valid ${resource} evidence`);
        }
      }
      if (
        counters.expectedDeliveries !== configuration.runs * recipients ||
        counters.delivered !== counters.expectedDeliveries ||
        counters.messageLoss !== 0 ||
        counters.duplicatesSuppressed !== 1 ||
        counters.sameKeyRetries !== 1
      ) {
        throw new Error(`${name} lacks complete delivery, loss, and retry evidence`);
      }
      if (name === 'local-direct-cli') {
        if (counters.notifyUnavailable !== 0) {
          throw new Error('local direct comparison lacks equivalent notification coverage');
        }
        assertSummary('local direct notification', counters.notifyLatency, configuration.runs);
      }
      if (
        name.endsWith('-direct-cli') &&
        (typeof counters.notifyConnectorPath !== 'string' ||
          counters.notifyConnectorPath !== environment.notifyConnectorPath ||
          typeof counters.notifyRecipientCheck !== 'string' ||
          !counters.notifyRecipientCheck.trim())
      ) {
        throw new Error(`${name} lacks notification connector/recipient evidence`);
      }
      if (
        name.endsWith('-group-cli') &&
        (!Object.hasOwn(counters, 'notifyLatency') ||
          counters.notifyLatency !== null ||
          counters.notifyUnavailable !== 0 ||
          !Object.hasOwn(counters, 'notifyConnectorPath') ||
          counters.notifyConnectorPath !== null ||
          !Object.hasOwn(counters, 'notifyRecipientCheck') ||
          counters.notifyRecipientCheck !== null)
      ) {
        throw new Error(`${name} has invalid group-notification absence evidence`);
      }
    }
    if (name === 'inbox-1k-unread-cli' || name === 'status-1k-unread-cli') {
      if (counters.backlog !== configuration.backlog) {
        throw new Error(`${name} lacks the configured backlog evidence`);
      }
    }
    if (name.startsWith('cloud-') || name.startsWith('edge-')) {
      if (!Number.isFinite(counters.networkFloorMs) || counters.networkFloorMs < 0) {
        throw new Error(`${name} lacks a measured network floor`);
      }
    }
    if (name === 'replay-10k-history-cli') {
      const replayMessages =
        configuration.history + configuration.runs + configuration.warmupRuns + 1;
      if (
        counters.history !== configuration.history ||
        counters.replayMessages !== replayMessages ||
        counters.stableIdsVerified !== replayMessages ||
        counters.exactBodiesVerified !== replayMessages ||
        counters.requiredFactsVerified !== configuration.history ||
        counters.stableIdRetrieved !== true ||
        counters.requiredFactRetained !== true ||
        !Number.isSafeInteger(scenario?.resources?.inputTokens) ||
        scenario.resources.inputTokens <= 0 ||
        scenario.resources.tokenizer !== 'cl100k_base'
      ) {
        throw new Error(
          'replay comparison lacks complete stable-ID, content, recall, or token evidence',
        );
      }
    }
    if (name === 'ack-cli' && counters.acknowledged !== true) {
      throw new Error('acknowledgement evidence is missing');
    }
    if (
      name === 'restart-recovery-cli' &&
      (counters.messagePreserved !== true ||
        counters.acknowledgementPersisted !== true ||
        typeof counters.reconnect !== 'string' ||
        !counters.reconnect.trim())
    ) {
      throw new Error('restart recovery evidence is missing');
    }
  }
  for (const [gapName, prefix] of [
    ['cloudRelay', 'cloud-'],
    ['edge', 'edge-'],
  ]) {
    const measured = Object.keys(report.scenarios ?? {}).some((name) => name.startsWith(prefix));
    const gap = report.unmeasured?.[gapName];
    if (!measured && !gap) throw new Error(`${gapName} has neither measured scenarios nor a gap`);
    if (gap) {
      const floor = gap.networkFloorMs;
      if (
        gap.status !== 'unavailable' ||
        typeof gap.reason !== 'string' ||
        !gap.reason.trim() ||
        !(floor === null || (Number.isFinite(floor) && floor >= 0))
      ) {
        throw new Error(`${gapName} has an invalid unavailable/network-floor contract`);
      }
    }
  }
}

function parseOptions(argv) {
  const options = {
    runs: 10,
    payloadBytes: 1024,
    backlog: 1000,
    history: 10000,
    concurrency: 1,
    warmupRuns: 1,
    durability: 'agentmbx-default-transaction',
    transport: 'cli',
    out: null,
    compare: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--out') {
      options.out = argv[++i];
      if (!options.out) throw new Error('--out needs a new output path');
    } else if (key === '--compare') {
      options.compare = argv[++i];
      if (!options.compare) throw new Error('--compare needs a baseline report path');
    } else if (
      ['--runs', '--warmup-runs', '--payload-bytes', '--backlog', '--history'].includes(key)
    ) {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error(`${key} needs a positive integer`);
      const field = {
        '--runs': 'runs',
        '--warmup-runs': 'warmupRuns',
        '--payload-bytes': 'payloadBytes',
        '--backlog': 'backlog',
        '--history': 'history',
      }[key];
      options[field] = value;
    } else if (key === '--transport') {
      options.transport = argv[++i];
      if (!options.transport) throw new Error('--transport needs a transport name');
    } else throw new Error(`unknown option ${key}`);
  }
  if (!['cli', 'mbxrpc1-pooled'].includes(options.transport)) {
    throw new Error('--transport must be cli or mbxrpc1-pooled');
  }
  if (options.compare && options.transport === 'cli') {
    throw new Error('--compare requires --transport mbxrpc1-pooled');
  }
  if (
    options.warmupRuns > 100 ||
    options.payloadBytes > 200000 ||
    options.backlog > 100000 ||
    options.history > 100000
  ) {
    throw new Error('payload and history bounds exceed the isolated fixture budget');
  }
  if (options.history < options.backlog) throw new Error('--history must be at least --backlog');
  return options;
}

function runProcess(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const started = performance.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    child.on('error', fail);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 1000);
      force.unref();
      fail(new Error(`${args[0]} exceeded ${options.timeoutMs ?? 10000} ms`));
    }, options.timeoutMs ?? 10000);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const result = { code, stdout, stderr, ms: performance.now() - started };
      if (code !== 0)
        reject(new Error(`${args[0]} exited ${code}: ${stderr.trim().slice(0, 300)}`));
      else resolveRun(result);
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

/** Hash only declared source files, excluding incidental installed dependency trees. */
export function measuredTreeHash(root) {
  const hash = createHash('sha256');
  const visit = (relative) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (name === 'node_modules') continue;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) {
        hash.update(name);
        hash.update('\0');
        hash.update(readFileSync(join(root, name)));
        hash.update('\0');
      }
    }
  };
  visit('');
  return hash.digest('hex');
}

/** Copy the declared AgentMBX package into the isolated sandbox without invoking its CLI. */
export async function prepareAgentMbx(sandbox, fixtureVersion = FIXTURE_AGENTMBX_VERSION) {
  const checkout = process.env.AGENTMBX_CHECKOUT;
  const sandboxHome = join(sandbox, 'home');
  mkdirSync(sandboxHome, { recursive: true });
  const env = isolatedEnv(sandboxHome, undefined, {
    NPM_CONFIG_CACHE: join(sandbox, 'npm-cache'),
  });
  const root = join(sandbox, 'agentmbx');
  const sourceRoot = checkout ? resolve(checkout) : root;
  let registry = { integrity: null, shasum: null, gitHead: null };
  if (!checkout) {
    const answer = await runProcess(
      'npm',
      ['pack', `agentmbx@${fixtureVersion}`, '--pack-destination', sandbox, '--json'],
      { env, timeoutMs: 30000 },
    );
    const [packed] = JSON.parse(answer.stdout);
    if (
      packed?.version !== fixtureVersion ||
      typeof packed.filename !== 'string' ||
      packed.filename !== basename(packed.filename)
    ) {
      throw new Error(`npm returned an invalid agentmbx@${fixtureVersion} package`);
    }
    registry = {
      integrity: packed.integrity ?? null,
      shasum: packed.shasum ?? null,
      gitHead: typeof packed.gitHead === 'string' ? packed.gitHead : null,
    };
    if (!registry.gitHead) {
      const answer = await runProcess(
        'npm',
        ['view', `agentmbx@${fixtureVersion}`, 'gitHead', '--json'],
        { env, timeoutMs: 30000 },
      );
      if (answer.stdout.trim()) {
        const gitHead = JSON.parse(answer.stdout);
        if (typeof gitHead === 'string') registry.gitHead = gitHead;
      }
    }
    if (!registry.integrity && !registry.shasum) {
      throw new Error(`npm returned no package integrity for agentmbx@${fixtureVersion}`);
    }
    mkdirSync(root, { recursive: true });
    await runProcess(
      'tar',
      ['-xzf', join(sandbox, packed.filename), '-C', root, '--strip-components', '1'],
      { env },
    );
  }
  const pkgText = readFileSync(join(sourceRoot, 'package.json'), 'utf8');
  const pkg = JSON.parse(pkgText);
  if (pkg.version !== fixtureVersion) {
    throw new Error(
      `private fixture setup requires AgentMBX ${fixtureVersion}; found ${pkg.version}`,
    );
  }
  if (checkout) {
    mkdirSync(root, { recursive: true });
    copyFileSync(join(sourceRoot, 'package.json'), join(root, 'package.json'));
    if (existsSync(join(sourceRoot, 'package-lock.json'))) {
      copyFileSync(join(sourceRoot, 'package-lock.json'), join(root, 'package-lock.json'));
    }
    for (const directory of ['bin', 'src']) {
      cpSync(join(sourceRoot, directory), join(root, directory), { recursive: true });
    }
    const dependencyCount =
      Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
    if (dependencyCount > 0) {
      const lockPath = join(root, 'package-lock.json');
      if (!existsSync(lockPath)) {
        throw new Error('checkout dependencies require a package-lock.json with integrity');
      }
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (!Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 2) {
        throw new Error('checkout dependencies require package-lock.json lockfileVersion >= 2');
      }
      const unlocked = Object.entries(lock.packages ?? {})
        .filter(
          ([name, entry]) =>
            name && (typeof entry?.integrity !== 'string' || entry.integrity.length === 0),
        )
        .map(([name]) => name);
      if (unlocked.length > 0) {
        throw new Error(`checkout dependencies without lockfile integrity: ${unlocked.join(', ')}`);
      }
      await runProcess(
        'npm',
        ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=true'],
        {
          cwd: root,
          env: { ...env, NPM_CONFIG_PACKAGE_LOCK: 'true' },
          timeoutMs: 120000,
        },
      );
    }
  }
  return {
    root,
    sourceRoot,
    bin: join(root, 'bin', 'agentmbx.js'),
    moduleDir: checkout ? 'src' : 'dist',
    version: pkg.version,
    packageJsonSha256: createHash('sha256').update(pkgText).digest('hex'),
    measuredTreeSha256: measuredTreeHash(root),
    registryIntegrity: registry.integrity ?? null,
    registryShasum: registry.shasum ?? null,
    gitHead: registry.gitHead,
  };
}

async function loadFixtureModules(root, moduleDir, includeRelay = false) {
  if (includeRelay) process.env.MBX_RPC_STAGES = '1';
  const extension = moduleDir === 'dist' ? '.js' : '.ts';
  const load = (file) => import(pathToFileURL(join(root, moduleDir, file + extension)).href);
  const [{ MbxNode }, { buildEnvelope }, relay] = await Promise.all([
    load('node'),
    load('envelope'),
    includeRelay ? load('mcp-relay') : Promise.resolve(null),
  ]);
  return { MbxNode, buildEnvelope, startMcpRelay: relay?.startMcpRelay };
}

async function startMcpIdentity(home, bin, name, providerHome = join(home, '..', 'home')) {
  const env = isolatedEnv(providerHome, home, {
    MBX_AGENT: name,
    MBX_CLI: 'claude',
    MBX_RPC_STAGES: '1',
  });
  const child = spawn(process.execPath, [bin, 'mcp'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', (error) => {
    stderr = `${stderr}\n${error.message}`.slice(-4000);
  });
  let buffer = '';
  let stderr = '';
  let nextId = 0;
  const pending = new Map();
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        child.kill('SIGTERM');
        reject(new Error(`MCP ${method} timed out for ${name}`));
      }, 5000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveRequest(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  try {
    await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'agentmbx-baseline', version: '1' },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    );
    const claimed = await request('tools/call', {
      name: 'mbx_identity',
      arguments: { action: 'claim', name },
    });
    if (claimed.isError) {
      const detail = JSON.stringify(claimed).slice(0, 1000);
      throw new Error(`MCP claim failed for ${name}: ${detail}; stderr: ${stderr.slice(-500)}`);
    }
    const identified = await request('tools/call', {
      name: 'mbx_whoami',
      arguments: { role: 'benchmark', description: 'isolated T15333 fixture' },
    });
    if (identified.isError) throw new Error(`MCP role assignment failed for ${name}`);
    const session = identified.structuredContent?.harness_session;
    if (typeof session !== 'string' || !session) {
      throw new Error(`MCP identity ${name} returned no harness session`);
    }
    return { child, name, session };
  } catch (error) {
    await stopMcpIdentity({ child });
    throw error;
  }
}

async function stopMcpIdentity(client) {
  const child = client.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.end();
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  try {
    await once(child, 'exit');
  } finally {
    clearTimeout(force);
  }
}

async function providerFixture(home, bin, name) {
  const providerHome = join(home, `provider-home-${name}`);
  const sessionId = `claude-${name}-${process.pid}`;
  mkdirSync(join(providerHome, '.claude', 'sessions'), { recursive: true });
  writeFileSync(
    join(providerHome, '.claude', 'sessions', `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId }),
  );
  const identity = await startMcpIdentity(home, bin, name, providerHome);
  let rpcClientPromise;
  const rpcClient = () => {
    rpcClientPromise ??= import(
      pathToFileURL(
        resolve(import.meta.dirname, '../../packages/core/dist/orchestrate/agentmbx-rpc.js'),
      ).href
    ).then(({ createMbxRpcClient }) =>
      createMbxRpcClient({ socketPath: join(home, 'mcp.sock'), timeoutMs: 8000 }),
    );
    return rpcClientPromise;
  };
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  emit({ type: 'ready', session: identity.session });
  let work = Promise.resolve();
  createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.type !== 'cli' && request.type !== 'rpc') return;
    work = work.then(async () => {
      if (request.session !== identity.session) {
        emit({ type: 'hook-result', id: request.id, stdout: '', stderr: 'session mismatch' });
        return;
      }
      if (request.type === 'rpc') {
        const started = performance.now();
        let capabilities;
        try {
          const client = await rpcClient();
          capabilities = await client.capabilities();
          if (capabilities === null) {
            const probe = await client.call({ verb: 'version', args: {} });
            throw new Error(`AgentMBX RPC version failed: ${JSON.stringify(probe)}`);
          }
          const result = await client.call({
            verb: request.verb,
            args: { ...request.args, cli: 'claude', session: request.session },
          });
          emit({
            type: 'hook-result',
            id: request.id,
            stdout: result.ok ? JSON.stringify(result.data) : '',
            stderr: result.ok
              ? ''
              : `${JSON.stringify(result)}; capabilities=${JSON.stringify(capabilities)}`,
            ms: performance.now() - started,
            stages: result.stages,
            mono: result.mono,
          });
        } catch (error) {
          emit({
            type: 'hook-result',
            id: request.id,
            stdout: '',
            stderr: `${error instanceof Error ? error.message : String(error)}; capabilities=${JSON.stringify(capabilities)}`,
            ms: performance.now() - started,
          });
        }
        return;
      }
      const env = isolatedEnv(providerHome, home);
      try {
        const result = await runProcess(process.execPath, [bin, ...request.args], {
          env,
          input: request.input,
        });
        emit({
          type: 'hook-result',
          id: request.id,
          stdout: result.stdout,
          stderr: result.stderr,
          ms: result.ms,
        });
      } catch (error) {
        emit({
          type: 'hook-result',
          id: request.id,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });
  process.stdin.on('end', async () => {
    await work;
    if (rpcClientPromise) await (await rpcClientPromise).close?.();
    await stopMcpIdentity(identity);
    process.exit(0);
  });
}

async function startProviderIdentity(home, bin, name) {
  const providerHome = join(home, `provider-home-${name}`);
  const child = spawn(process.execPath, [SCRIPT_PATH, '--provider-fixture', home, bin, name], {
    env: isolatedEnv(providerHome, home),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 0;
  let stderr = '';
  let spawnError;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const lines = createInterface({ input: child.stdout });
  const provider = {
    child,
    name,
    session: null,
    call: (
      session,
      args = ['hook', 'prompt', '--cli', 'claude'],
      input = JSON.stringify({ session_id: session, cwd: home, prompt: 'benchmark notice' }),
    ) => {
      const id = ++nextId;
      const answer = new Promise((resolveCall, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`provider hook timed out for ${name}`));
        }, 10000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolveCall(value);
          },
        });
      });
      child.stdin.write(JSON.stringify({ type: 'cli', id, session, args, input }) + '\n');
      return answer.then((result) => {
        if (!result.stdout && result.stderr) {
          throw new Error(`provider CLI failed for ${name}: ${result.stderr}`);
        }
        return result;
      });
    },
    rpc: (session, verb, args) => {
      const id = ++nextId;
      const answer = new Promise((resolveCall, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`provider RPC ${verb} timed out for ${name}`));
        }, 10000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolveCall(value);
          },
        });
      });
      child.stdin.write(JSON.stringify({ type: 'rpc', id, session, verb, args }) + '\n');
      return answer.then((result) => {
        if (result.stderr) throw new Error(`RPC ${verb} failed for ${name}: ${result.stderr}`);
        return result;
      });
    },
  };
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    if (message.type === 'ready') provider.session = message.session;
    if (message.type === 'hook-result') {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      waiter?.resolve(message);
    }
  });
  for (let i = 0; i < 100 && provider.session === null; i += 1) {
    if (spawnError)
      throw new Error(`provider fixture spawn failed for ${name}: ${spawnError.message}`);
    if (child.exitCode !== null) throw new Error(`provider fixture exited: ${stderr}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  if (!provider.session) throw new Error(`provider fixture was not ready for ${name}: ${stderr}`);
  return provider;
}

async function makeFixture(modules, home, bin, useRpc = false) {
  const node = new modules.MbxNode(home, { host: 'bench-local' });
  const clients = [];
  try {
    for (const name of ['sender', 'direct', 'group-a', 'group-b']) {
      clients.push(
        name === 'direct' || useRpc
          ? await startProviderIdentity(home, bin, name)
          : await startMcpIdentity(home, bin, name),
      );
    }
    return { node, clients };
  } catch (error) {
    await Promise.all(clients.map((client) => stopMcpIdentity(client)));
    node.close();
    throw error;
  }
}

function fileBytes(path, required = false) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (!required && error?.code === 'ENOENT') return null;
    throw new Error(`cannot read benchmark storage ${path}: ${error.message}`);
  }
}

function parseSend(result) {
  const parsed = JSON.parse(result.stdout);
  const id = parsed.id ?? parsed.data?.id;
  if (typeof id !== 'string' || !id) throw new Error('send returned no message id');
  return { id, duplicate: parsed.duplicate === true || parsed.data?.duplicate === true };
}

async function promptNotification(provider, session) {
  const started = performance.now();
  const result = await provider.call(session);
  if (!result.stdout) return { available: false, ms: null };
  const hook = JSON.parse(result.stdout);
  const context = hook.hookSpecificOutput?.additionalContext;
  const unread = /(\d+) unread/.exec(context ?? '');
  if (hook.hookSpecificOutput?.hookEventName !== 'UserPromptSubmit' || !unread) {
    throw new Error('notification hook returned an invalid UserPromptSubmit payload');
  }
  const elapsed = performance.now() - started;
  const repeat = await provider.call(session);
  if (repeat.stdout !== '') throw new Error('notification repeated without a new message');
  return {
    available: true,
    unread: Number(unread[1]),
    ms: elapsed,
    noticeBytes: Buffer.byteLength(result.stdout),
  };
}

function seedHistory(node, modules, expectDirect, start, end, payload) {
  const insert = node.store.db.prepare(
    'INSERT INTO messages(id,ts,from_addr,thread,kind,subject,body,envelope,origin,trust,received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  const deliver = node.store.db.prepare(
    'INSERT INTO deliveries(msg_id,agent,state,updated_at) VALUES (?,?,?,?)',
  );
  node.store.tx(() => {
    for (let i = start; i < end; i += 1) {
      const body = `required-fact-${i}:${payload}`;
      const envelope = modules.buildEnvelope({
        from: 'sender@bench-local',
        to: ['direct'],
        subject: `history ${i}`,
        body,
        kind: 'message',
      });
      const receivedAt = new Date().toISOString();
      insert.run(
        envelope.id,
        envelope.ts,
        envelope.from,
        envelope.thread,
        'message',
        envelope.subject,
        body,
        JSON.stringify(envelope),
        'local',
        'local',
        receivedAt,
      );
      deliver.run(envelope.id, 'direct', 'delivered', receivedAt);
      expectDirect(envelope.id, body);
    }
  });
}

function formatRecordedCommand(rawArgv) {
  const scriptCmd = ['node', 'scripts/bench/agentmbx-transport.mjs', ...rawArgv].join(' ');
  const cls = process.env.CLEO_RUN_CLASS;
  if (!cls) return scriptCmd;
  const cliClass = cls === 'test-run' ? 'test' : cls;
  return `cleo run --wait --class ${cliClass} -- ${scriptCmd}`;
}

async function runBaselineInSandbox(options, sandbox, rawArgv = []) {
  const useRpc = options.transport === 'mbxrpc1-pooled';
  const agentmbx = await prepareAgentMbx(sandbox, agentMbxFixtureVersion(useRpc));
  const modules = await loadFixtureModules(agentmbx.root, agentmbx.moduleDir, useRpc);
  const home = join(sandbox, 'mbx');
  const sandboxHome = join(sandbox, 'home');
  mkdirSync(home, { recursive: true });
  const env = isolatedEnv(sandboxHome, home);
  const cli = async (args, input) =>
    runProcess(process.execPath, [agentmbx.bin, ...args], { env, input });
  const fixture = await makeFixture(modules, home, agentmbx.bin, useRpc);
  if (useRpc) fixture.relay = modules.startMcpRelay(fixture.node);
  trace(`fixture ready: transport=${options.transport}`);
  const { node } = fixture;
  const sessionOf = (name) => {
    const session = fixture.clients.find((client) => client.name === name)?.session;
    if (!session) throw new Error(`fixture has no live MCP session for ${name}`);
    return session;
  };
  const directSession = sessionOf('direct');
  const directProvider = fixture.clients.find((client) => client.name === 'direct');
  const providerOf = (name) => {
    const provider = fixture.clients.find((client) => client.name === name);
    if (!provider) throw new Error(`fixture has no provider for ${name}`);
    return provider;
  };
  const directCli = (args, input) => directProvider.call(directSession, args, input);
  const gitEnv = isolatedEnv(sandboxHome);
  const cleoSha = (
    await runProcess('git', ['rev-parse', 'HEAD'], {
      cwd: resolve(import.meta.dirname, '../..'),
      env: gitEnv,
    })
  ).stdout.trim();
  const agentMbxSha = await runProcess('git', ['rev-parse', 'HEAD'], {
    cwd: agentmbx.sourceRoot,
    env: gitEnv,
  })
    .then((result) => result.stdout.trim())
    .catch(() => agentmbx.gitHead);
  if (process.env.AGENTMBX_CHECKOUT && !agentMbxSha) {
    throw new Error('AGENTMBX_CHECKOUT must be a git checkout with a readable HEAD');
  }
  const scenarios = {};
  const record = (name, values) => {
    const warmupSamples = values.warmupSamples ?? [];
    const latency = summarize(values.samples, values.totalMessages ?? values.samples.length);
    const steadyState =
      values.samples.length > 1
        ? summarize(
            values.samples.slice(1),
            values.steadyStateMessages ?? values.samples.length - 1,
          )
        : null;
    scenarios[name] = {
      transport: values.transport ?? 'cli',
      latency,
      coldStartMs: ROUND(warmupSamples.length > 0 ? warmupSamples[0] : values.samples[0]),
      steadyState,
      warmupRunsExecuted: warmupSamples.length,
      warmupSamplesMs: warmupSamples.map(ROUND),
      counters: values.counters ?? {},
      resources: values.resources ?? {},
      stageSamples: values.stageSamples ?? [],
    };
  };
  const deliveryRows = async (id, recipient) => {
    const args = [
      'inbox',
      '--as',
      recipient,
      '--all',
      '--newest',
      '--limit',
      '50',
      '--cli',
      'claude',
      '--session',
      sessionOf(recipient),
      '--json',
    ];
    const result = useRpc
      ? await providerOf(recipient).rpc(sessionOf(recipient), 'inbox', {
          as: recipient,
          all: true,
          newest: true,
          limit: 50,
        })
      : recipient === 'direct'
        ? await directCli(args)
        : await cli(args);
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed) ? parsed : parsed.messages;
    if (!Array.isArray(rows)) throw new Error(`inbox for ${recipient} returned no rows`);
    return rows.filter((row) => row.id === id);
  };
  const send = async (to, key, body) => {
    const subject = `baseline ${key}`;
    const result = useRpc
      ? await providerOf('sender').rpc(sessionOf('sender'), 'send', {
          as: 'sender',
          to,
          subject,
          body,
          kind: 'request',
          idempotency_key: key,
        })
      : await cli([
          'send',
          '--as',
          'sender',
          '--to',
          to,
          '--subject',
          subject,
          '-m',
          body,
          '--kind',
          'request',
          '--idempotency-key',
          key,
          '--cli',
          'claude',
          '--session',
          sessionOf('sender'),
          '--json',
        ]);
    return { ...parseSend(result), ms: result.ms, stages: result.stages, mono: result.mono };
  };
  try {
    const prefix = `baseline-${randomUUID()}:`;
    const payload = prefix + 'x'.repeat(options.payloadBytes - Buffer.byteLength(prefix));
    if (Buffer.byteLength(payload) !== options.payloadBytes) {
      throw new Error('payload sizing is not exact');
    }
    const expectedBodies = new Map();
    const expectDirect = (id, body) => {
      if (expectedBodies.has(id)) throw new Error(`fixture reused message id ${id}`);
      expectedBodies.set(id, body);
    };
    const directStatusResult = useRpc
      ? await directProvider.rpc(directSession, 'status', {})
      : await directCli([
          'status',
          '--cli',
          'claude',
          '--session',
          directSession,
          '--json',
          '--schema',
          'mbx.status/v1',
        ]);
    const directStatus = JSON.parse(directStatusResult.stdout);
    const directName = directStatus.identity?.name ?? directStatus.agent;
    if (directName !== 'direct') {
      throw new Error(
        `notification session resolves to ${directName ?? 'nobody'}, not direct: ${JSON.stringify(directStatus).slice(0, 1000)}`,
      );
    }
    await directProvider.call(directSession);
    for (const [name, to, recipients] of [
      ['local-direct-cli', 'direct', ['direct']],
      ['local-group-cli', 'group-a,group-b', ['group-a', 'group-b']],
    ]) {
      trace(`${name}: begin`);
      const warmupSamples = [];
      for (let w = 0; w < options.warmupRuns; w += 1) {
        const sent = await send(to, `${name}:warmup:${w}:${randomUUID()}`, payload);
        warmupSamples.push(sent.ms);
        if (name === 'local-direct-cli') {
          expectDirect(sent.id, payload);
          const notified = await promptNotification(directProvider, directSession);
          if (notified.available && notified.unread !== w + 1) {
            throw new Error(
              `warmup notification reported ${notified.unread} unread; expected ${w + 1}`,
            );
          }
        }
        for (const recipient of recipients) {
          const rows = await deliveryRows(sent.id, recipient);
          if (rows.length !== 1 || rows[0].state === 'acked') {
            throw new Error(`${name} warmup delivered ${rows.length} live copies to ${recipient}`);
          }
        }
      }
      const cpu = process.cpuUsage();
      const samples = [];
      const stageSamples = [];
      const notifySamples = [];
      let notifyUnavailable = 0;
      let delivered = 0;
      for (let i = 0; i < options.runs; i += 1) {
        const sent = await send(to, `${name}:${randomUUID()}`, payload);
        samples.push(sent.ms);
        stageSamples.push({ stages: sent.stages ?? null, mono: sent.mono ?? null });
        if (name === 'local-direct-cli') expectDirect(sent.id, payload);
        if (name === 'local-direct-cli') {
          const notified = await promptNotification(directProvider, directSession);
          if (notified.available) {
            const expectedUnread = options.warmupRuns + i + 1;
            if (notified.unread !== expectedUnread) {
              throw new Error(
                `notification reported ${notified.unread} unread; expected ${expectedUnread}`,
              );
            }
            notifySamples.push(notified.ms);
          } else notifyUnavailable += 1;
        }
        for (const recipient of recipients) {
          const rows = await deliveryRows(sent.id, recipient);
          if (rows.length !== 1 || rows[0].state === 'acked') {
            throw new Error(`${name} delivered ${rows.length} live copies to ${recipient}`);
          }
          delivered += 1;
        }
      }
      const first = await send(to, `${name}:duplicate-check`, payload);
      if (name === 'local-direct-cli') expectDirect(first.id, payload);
      const duplicate = await send(to, `${name}:duplicate-check`, payload);
      if (!duplicate.duplicate || duplicate.id !== first.id)
        throw new Error(`${name} idempotency failed`);
      const cpuUsed = process.cpuUsage(cpu);
      record(name, {
        transport: useRpc ? options.transport : 'cli',
        samples,
        warmupSamples,
        stageSamples,
        counters: {
          expectedDeliveries: options.runs * recipients.length,
          delivered,
          duplicatesSuppressed: 1,
          sameKeyRetries: 1,
          retryScope: 'local-send-idempotency-key',
          messageLoss: options.runs * recipients.length - delivered,
          notifyLatency:
            name === 'local-direct-cli' && notifySamples.length ? summarize(notifySamples) : null,
          notifyUnavailable,
          notifyConnectorPath: name === 'local-direct-cli' ? 'direct-mcp-and-cli-hook' : null,
          notifyRecipientCheck:
            name === 'local-direct-cli' ? 'exact cli+session status resolved to direct' : null,
        },
        resources: {
          harnessCpuMs: (cpuUsed.user + cpuUsed.system) / 1000,
          harnessMaxRssBytes: process.resourceUsage().maxRSS * 1024,
          storeBytes: fileBytes(join(home, 'mbx.db'), true),
          walBytes: fileBytes(join(home, 'mbx.db-wal')),
        },
      });
    }

    trace('direct/group complete; seeding backlog');
    seedHistory(node, modules, expectDirect, 0, options.backlog, payload);
    trace('backlog seeded');
    for (const [name, args] of [
      [
        'inbox-1k-unread-cli',
        ['inbox', '--as', 'direct', '--cli', 'claude', '--session', directSession, '--json'],
      ],
      [
        'status-1k-unread-cli',
        [
          'status',
          '--cli',
          'claude',
          '--session',
          directSession,
          '--json',
          '--schema',
          'mbx.status/v1',
        ],
      ],
    ]) {
      const invoke = () => {
        if (!useRpc) return directCli(args);
        return name === 'inbox-1k-unread-cli'
          ? directProvider.rpc(directSession, 'inbox', { as: 'direct' })
          : directProvider.rpc(directSession, 'status', {});
      };
      const warmupSamples = [];
      for (let w = 0; w < options.warmupRuns; w += 1) {
        warmupSamples.push((await invoke()).ms);
      }
      const samples = [];
      for (let i = 0; i < options.runs; i += 1) samples.push((await invoke()).ms);
      record(name, {
        transport: useRpc ? options.transport : 'cli',
        samples,
        warmupSamples,
        counters: { backlog: options.backlog },
      });
    }

    trace('inbox/status complete; seeding history');
    seedHistory(node, modules, expectDirect, options.backlog, options.history, payload);
    trace('history seeded; replay warm-up');
    const replayWarmupSamples = [];
    for (let w = 0; w < options.warmupRuns; w += 1) {
      const warmupResult = await directCli([
        'replay',
        '--as',
        'direct',
        '--cli',
        'claude',
        '--session',
        directSession,
        '--limit',
        '50',
        '--max-bytes',
        '262144',
      ]);
      const warmupPage = JSON.parse(warmupResult.stdout);
      if (!Array.isArray(warmupPage.messages)) {
        throw new Error('replay warmup page has no messages array');
      }
      replayWarmupSamples.push(warmupResult.ms);
    }
    const replaySamples = [];
    const replayOutputs = [];
    const replayRows = [];
    let firstPageMessages = 0;
    let cursor;
    let lastId = null;
    do {
      const args = [
        'replay',
        '--as',
        'direct',
        '--cli',
        'claude',
        '--session',
        directSession,
        '--limit',
        '50',
        '--max-bytes',
        '262144',
        ...(cursor ? ['--cursor', cursor] : []),
      ];
      const result = await directCli(args);
      replaySamples.push(result.ms);
      if (replaySamples.length % 25 === 0) trace(`replay pages=${replaySamples.length}`);
      replayOutputs.push(result.stdout);
      const page = JSON.parse(result.stdout);
      if (!Array.isArray(page.messages)) throw new Error('replay page has no messages array');
      if (replaySamples.length === 1) firstPageMessages = page.messages.length;
      replayRows.push(...page.messages);
      lastId = page.messages.at(-1)?.id ?? lastId;
      cursor = page.next_cursor;
      if (page.has_more && !cursor) throw new Error('replay has more rows but no cursor');
      if (!page.has_more) break;
    } while (
      replaySamples.length <
      Math.ceil((options.history + options.runs + options.warmupRuns + 1) / 50) + 10
    );
    trace(`counting ${replayOutputs.length} replay pages`);
    const replayTokens = (await countCl100kTokens(replayOutputs)).reduce((sum, n) => sum + n, 0);
    trace('token counting complete');
    const replayAudit = auditReplay(replayRows, expectedBodies);
    if (!lastId) throw new Error('replay returned no final stable ID');
    const retrieved = await directCli([
      'read',
      lastId,
      '--as',
      'direct',
      '--cli',
      'claude',
      '--session',
      directSession,
    ]);
    const expectedLastBody = expectedBodies.get(lastId);
    if (!retrieved.stdout.includes(expectedLastBody)) {
      throw new Error('stable-ID retrieval changed the final required fact');
    }
    record('replay-10k-history-cli', {
      samples: replaySamples,
      warmupSamples: replayWarmupSamples,
      totalMessages: replayRows.length,
      steadyStateMessages: replayRows.length - firstPageMessages,
      counters: {
        history: options.history,
        replayMessages: replayRows.length,
        firstPageMessages,
        ...replayAudit,
        requiredFactsVerified: options.history,
        stableIdRetrieved: true,
        requiredFactRetained: true,
      },
      resources: { inputTokens: replayTokens, tokenizer: 'cl100k_base' },
    });

    trace(`replay complete: pages=${replaySamples.length}; acknowledgement`);
    const ack = await directCli([
      'ack',
      lastId,
      '--as',
      'direct',
      '--cli',
      'claude',
      '--session',
      directSession,
      '--json',
    ]);
    if (!ack.stdout.trim()) throw new Error('ack returned no receipt');
    record('ack-cli', { samples: [ack.ms], counters: { acknowledged: true } });

    const persisted = await deliveryRows(lastId, 'direct');
    if (persisted.length !== 1 || persisted[0].state !== 'acked') {
      throw new Error('ack was not durable in the isolated store');
    }
    node.close();
    const restartStarted = performance.now();
    const restartRead = await directCli([
      'read',
      lastId,
      '--as',
      'direct',
      '--cli',
      'claude',
      '--session',
      directSession,
    ]);
    if (!restartRead.stdout.includes(expectedLastBody)) {
      throw new Error('restart changed the final required fact');
    }
    const reopenedInbox = JSON.parse(
      (
        await directCli([
          'inbox',
          '--as',
          'direct',
          '--all',
          '--newest',
          '--limit',
          '50',
          '--cli',
          'claude',
          '--session',
          directSession,
          '--json',
        ])
      ).stdout,
    );
    const reopenedRows = Array.isArray(reopenedInbox) ? reopenedInbox : reopenedInbox.messages;
    const delivery = reopenedRows.find((row) => row.id === lastId);
    if (delivery?.state !== 'acked') throw new Error('restart lost the durable acknowledgement');
    record('restart-recovery-cli', {
      samples: [performance.now() - restartStarted],
      counters: {
        reconnect: 'closed the fixture store and verified it through fresh CLI processes',
        messagePreserved: true,
        acknowledgementPersisted: true,
      },
    });

    const environment = {
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? 'unknown',
      totalMemoryBytes: totalmem(),
      cleoSha,
      agentmbxVersion: agentmbx.version,
      agentmbxSha: agentMbxSha,
      agentmbxSource: process.env.AGENTMBX_CHECKOUT ? 'git-checkout' : 'npm-package',
      agentmbxPackageJsonSha256: agentmbx.packageJsonSha256,
      agentmbxMeasuredTreeSha256: agentmbx.measuredTreeSha256,
      agentmbxRegistryIntegrity: agentmbx.registryIntegrity,
      agentmbxRegistryShasum: agentmbx.registryShasum,
      fixtureApiVersion: agentmbx.version,
      notifyConnectorPath: 'direct-mcp-and-cli-hook',
    };
    const report = {
      schema: SCHEMA,
      valid: true,
      createdAt: new Date().toISOString(),
      transport: options.transport,
      configuration: options,
      environment,
      provenance: {
        command: formatRecordedCommand(rawArgv),
        commit: cleoSha,
        runtime: `${environment.node} (${environment.platform} ${environment.arch})`,
        hardware: `${environment.cpu} (${environment.totalMemoryBytes} bytes RAM)`,
        governorClass: process.env.CLEO_RUN_CLASS ?? null,
        receiptId: process.env.CLEO_ADMISSION ?? null,
      },
      scenarios,
      unmeasured: {
        cloudRelay: {
          status: 'unavailable',
          reason: 'requires the two-host T928 fixture and an explicitly selected relay',
          networkFloorMs: null,
        },
        edge: {
          status: 'unavailable',
          reason: 'no second physical edge host or measured network path was selected',
          networkFloorMs: null,
        },
        ...(!scenarios['local-direct-cli']?.counters.notifyLatency
          ? {
              notification: {
                status: 'unavailable',
                reason: 'the direct provider fixture produced no notice',
                connectorPath: 'direct-mcp-and-cli-hook',
              },
            }
          : {}),
        childCpu:
          'Node exec does not expose child-resource usage portably; harness CPU is named per scenario',
      },
    };
    report.provenance.artifactSha256 = computeArtifactSha256(report);
    return report;
  } finally {
    await Promise.all(fixture.clients.map((client) => stopMcpIdentity(client)));
    fixture.relay?.stop();
    try {
      node.close();
    } catch {
      /* already closed after the reopen check */
    }
  }
}

async function runBaseline(options, rawArgv = []) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-agentmbx-baseline-')));
  try {
    return await runBaselineInSandbox(options, sandbox, rawArgv);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv[2] === '--provider-fixture') {
    await providerFixture(process.argv[3], process.argv[4], process.argv[5]);
    return;
  }
  let options;
  try {
    const rawArgv = process.argv.slice(2);
    options = parseOptions(rawArgv);
    const report = await runBaseline(options, rawArgv);
    if (options.compare) {
      const baselineText = readFileSync(resolve(options.compare), 'utf8');
      report.comparison = {
        baselinePath: options.compare,
        baselineSha256: createHash('sha256').update(baselineText).digest('hex'),
        scenarios: compareScenarios(JSON.parse(baselineText), report, {
          allowTransportChange: true,
        }),
      };
      report.provenance.artifactSha256 = computeArtifactSha256(report);
    }
    const output = JSON.stringify(report, null, 2) + '\n';
    if (options.out) writeFileSync(resolve(options.out), output, { flag: 'wx' });
    process.stdout.write(output);
  } catch (error) {
    const report = {
      schema: SCHEMA,
      valid: false,
      configuration: options,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack?.slice(0, 4000) : undefined,
      },
    };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 1;
  }
}

if (!isMainThread && workerData?.tokenCounter === true) {
  const encoding = await import('js-tiktoken').then((module) => module.getEncoding('cl100k_base'));
  parentPort?.postMessage(workerData.texts.map((text) => encoding.encode(text).length));
} else if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
