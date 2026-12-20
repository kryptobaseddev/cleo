#!/usr/bin/env node
/**
 * Reproducible AgentMBX CLI baseline against an isolated, leased local store.
 * The T929 socket transport is added by T15334 after its authoritative PR lands.
 *
 * @task T15333
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { arch, cpus, platform, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEMA = 'cleo.agentmbx-baseline/v1';

/** Percentile of ascending samples using linear interpolation. */
export function percentile(sorted, p) {
  if (!sorted.length) throw new Error('a percentile needs at least one sample');
  const index = (sorted.length - 1) * p;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

/** Latency and throughput summary; input order is retained in the returned samples. */
export function summarize(samples) {
  if (!samples.length || samples.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error('benchmark samples must be non-negative finite numbers');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, n) => sum + n, 0);
  const round = (n) => Math.round(n * 1000) / 1000;
  return {
    count: samples.length,
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    meanMs: round(totalMs / samples.length),
    messagesPerSecond: round((samples.length * 1000) / totalMs),
    samplesMs: samples.map(round),
  };
}

/** Compare identical workloads without hiding an empty or invalid candidate. */
export function compareScenarios(baseline, candidate) {
  for (const report of [baseline, candidate]) {
    if (report.valid !== true || report.schema !== SCHEMA) {
      throw new Error('both reports must be valid cleo.agentmbx-baseline/v1 results');
    }
  }
  const workload = (report) => {
    const { runs, payloadBytes, backlog, history } = report.configuration ?? {};
    return { runs, payloadBytes, backlog, history };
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
  const names = new Set([
    ...Object.keys(baseline.scenarios ?? {}),
    ...Object.keys(candidate.scenarios ?? {}),
  ]);
  if (names.size === 0) throw new Error('reports contain no scenarios');
  const comparisons = {};
  for (const name of names) {
    const before = baseline.scenarios?.[name]?.latency;
    const after = candidate.scenarios?.[name]?.latency;
    if (!before || !after || before.count !== after.count) {
      throw new Error(`scenario ${name} is missing or has a different sample count`);
    }
    if (before.p95Ms <= 0 || after.p95Ms <= 0) {
      throw new Error(`scenario ${name} has a non-positive p95`);
    }
    comparisons[name] = {
      baselineP95Ms: before.p95Ms,
      candidateP95Ms: after.p95Ms,
      p95Speedup: Math.round((before.p95Ms / after.p95Ms) * 1000) / 1000,
      baselineP50Ms: before.p50Ms,
      candidateP50Ms: after.p50Ms,
    };
  }
  return comparisons;
}

function parseOptions(argv) {
  const options = {
    runs: 10,
    payloadBytes: 1024,
    backlog: 1000,
    history: 10000,
    transport: 'cli',
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--out') {
      options.out = argv[++i];
      if (!options.out) throw new Error('--out needs a new output path');
    } else if (['--runs', '--payload-bytes', '--backlog', '--history'].includes(key)) {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value < 1)
        throw new Error(`${key} needs a positive integer`);
      const field = {
        '--runs': 'runs',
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
  if (options.transport !== 'cli') {
    throw new Error('only --transport cli is available before the T929 socket PR');
  }
  if (options.payloadBytes > 200000 || options.backlog > 100000 || options.history > 100000) {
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

async function installedAgentMbx() {
  const result = await runProcess('agentmbx', ['version', '--json']);
  const report = JSON.parse(result.stdout);
  const bin = report.bin;
  if (typeof bin !== 'string' || !bin) throw new Error('AgentMBX version did not name its binary');
  const root = dirname(dirname(realpathSync(bin)));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return { root, bin: realpathSync(bin), version: pkg.version };
}

async function loadFixtureModules(root) {
  const load = (file) => import(pathToFileURL(join(root, 'src', file)).href);
  const [
    { MbxNode },
    { IdentityLeases, inspectLeaseProcess },
    { registerIdentity },
    { fingerprint },
    { startMcpRelay },
  ] = await Promise.all([
    load('node.ts'),
    load('identity-leases.ts'),
    load('registry.ts'),
    load('crypto.ts'),
    load('mcp-relay.ts'),
  ]);
  return {
    MbxNode,
    IdentityLeases,
    inspectLeaseProcess,
    registerIdentity,
    fingerprint,
    startMcpRelay,
  };
}

function makeFixture(modules, home) {
  const node = new modules.MbxNode(home, { host: 'bench-local' });
  const leases = new modules.IdentityLeases(node.store);
  const start = modules.inspectLeaseProcess(process.pid).start;
  if (!start) throw new Error('cannot prove the benchmark process birth');
  const keyFp = modules.fingerprint(node.key.publicKey);
  for (const name of ['sender', 'direct', 'group-a', 'group-b']) {
    const session = `${name}-session`;
    modules.registerIdentity(node.store, { name, role: 'benchmark', by: 'T15333' });
    node.bindSession({
      agent: name,
      cli: 'claude',
      session_id: session,
      pid: process.pid,
      session_key: `${name}-key`,
    });
    leases.claim(name, { pid: process.pid, start, keyFp, cli: 'claude', sessionId: session });
  }
  const relay = modules.startMcpRelay(node);
  return { node, relay };
}

function fileBytes(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function parseSend(result) {
  const parsed = JSON.parse(result.stdout);
  const id = parsed.id ?? parsed.data?.id;
  if (typeof id !== 'string' || !id) throw new Error('send returned no message id');
  return { id, duplicate: parsed.duplicate === true || parsed.data?.duplicate === true };
}

function promptNotification(home, session) {
  return new Promise((resolvePrompt, reject) => {
    const input = Buffer.from(
      JSON.stringify({
        session_id: session,
        cwd: process.cwd(),
        prompt: 'benchmark notification check',
      }),
    ).toString('base64');
    const started = performance.now();
    const socket = createConnection(join(home, 'mcp.sock'));
    let output = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('notification socket exceeded 3000 ms'));
    }, 3000);
    socket.on('connect', () => socket.end(`MBXHOOK1 ${process.pid} ${input}\n`));
    socket.on('data', (chunk) => {
      output += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      clearTimeout(timer);
      const answer = output.trim().split(' ');
      if (answer[0] !== 'ok') {
        reject(new Error('daemon did not answer the prompt fast path'));
        return;
      }
      const notice = answer[1] ? Buffer.from(answer[1], 'base64').toString('utf8') : '';
      if (!notice.includes('[mbx]')) {
        reject(new Error('notification did not contain an MBX unread notice'));
        return;
      }
      resolvePrompt({ ms: performance.now() - started, noticeBytes: Buffer.byteLength(notice) });
    });
  });
}

async function runBaseline(options) {
  const agentmbx = await installedAgentMbx();
  const modules = await loadFixtureModules(agentmbx.root);
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-agentmbx-baseline-')));
  const home = join(sandbox, 'mbx');
  const sandboxHome = join(sandbox, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(sandboxHome, { recursive: true });
  const env = {
    ...process.env,
    HOME: sandboxHome,
    MBX_HOME: home,
    MBX_MCP_RELAY: '1',
    MBX_CHANNEL: '0',
    AGENTMBX_DEV: '0',
  };
  delete env.MBX_AGENT;
  delete env.MBX_SESSION;
  const cli = async (args) => runProcess(process.execPath, [agentmbx.bin, ...args], { env });
  const fixture = makeFixture(modules, home);
  const { node } = fixture;
  const cleoSha = (
    await runProcess('git', ['rev-parse', 'HEAD'], { cwd: resolve(import.meta.dirname, '../..') })
  ).stdout.trim();
  const agentMbxSha = await runProcess('git', ['rev-parse', 'HEAD'], { cwd: agentmbx.root })
    .then((result) => result.stdout.trim())
    .catch(() => null);
  const tokenEncoding = await import('js-tiktoken').then((module) =>
    module.getEncoding('cl100k_base'),
  );
  const scenarios = {};
  const record = (name, values) => {
    scenarios[name] = {
      latency: summarize(values.samples),
      counters: values.counters ?? {},
      resources: values.resources ?? {},
    };
  };
  const deliveryCount = (id, recipient) =>
    Number(
      node.store.db
        .prepare("SELECT count(*) n FROM deliveries WHERE msg_id=? AND agent=? AND state<>'acked'")
        .get(id, recipient).n,
    );
  const send = async (to, key, body) => {
    const result = await cli([
      'send',
      '--as',
      'sender',
      '--to',
      to,
      '--subject',
      `baseline ${key}`,
      '-m',
      body,
      '--idempotency-key',
      key,
      '--cli',
      'claude',
      '--session',
      'sender-session',
      '--json',
    ]);
    return { ...parseSend(result), ms: result.ms };
  };
  try {
    const payload =
      `baseline-${randomUUID()}:` + 'x'.repeat(Math.max(1, options.payloadBytes - 40));
    for (const [name, to, recipients] of [
      ['local-direct-cli', 'direct', ['direct']],
      ['local-group-cli', 'group-a,group-b', ['group-a', 'group-b']],
    ]) {
      const cpu = process.cpuUsage();
      const samples = [];
      const notifySamples = [];
      let delivered = 0;
      for (let i = 0; i < options.runs; i += 1) {
        const sent = await send(to, `${name}:${randomUUID()}`, `${payload}${i}`);
        samples.push(sent.ms);
        for (const recipient of recipients) {
          const count = deliveryCount(sent.id, recipient);
          if (count !== 1) throw new Error(`${name} delivered ${count} copies to ${recipient}`);
          delivered += 1;
        }
        if (name === 'local-direct-cli') {
          const notified = await promptNotification(home, 'direct-session');
          notifySamples.push(notified.ms);
        }
      }
      const first = await send(to, `${name}:duplicate-check`, payload);
      const duplicate = await send(to, `${name}:duplicate-check`, payload);
      if (!duplicate.duplicate || duplicate.id !== first.id)
        throw new Error(`${name} idempotency failed`);
      const cpuUsed = process.cpuUsage(cpu);
      record(name, {
        samples,
        counters: {
          expectedDeliveries: options.runs * recipients.length,
          delivered,
          duplicatesSuppressed: 1,
          messageLoss: options.runs * recipients.length - delivered,
          notifyLatency: name === 'local-direct-cli' ? summarize(notifySamples) : null,
        },
        resources: {
          harnessCpuMs: (cpuUsed.user + cpuUsed.system) / 1000,
          harnessMaxRssBytes: process.resourceUsage().maxRSS * 1024,
          storeBytes: fileBytes(join(home, 'mbx.db')),
          walBytes: fileBytes(join(home, 'mbx.db-wal')),
        },
      });
    }

    for (let i = 0; i < options.backlog; i += 1) {
      node.send({
        from: 'sender',
        to: ['direct'],
        subject: `backlog ${i}`,
        body: `required-fact-${i}:${payload}`,
        kind: 'message',
      });
    }
    for (const [name, args] of [
      [
        'inbox-1k-unread-cli',
        ['inbox', '--as', 'direct', '--cli', 'claude', '--session', 'direct-session', '--json'],
      ],
      [
        'status-1k-unread-cli',
        [
          'status',
          '--cli',
          'claude',
          '--session',
          'direct-session',
          '--json',
          '--schema',
          'mbx.status/v1',
        ],
      ],
    ]) {
      const samples = [];
      for (let i = 0; i < options.runs; i += 1) samples.push((await cli(args)).ms);
      record(name, { samples, counters: { backlog: options.backlog } });
    }

    for (let i = options.backlog; i < options.history; i += 1) {
      node.send({
        from: 'sender',
        to: ['direct'],
        subject: `history ${i}`,
        body: `required-fact-${i}:${payload}`,
        kind: 'message',
      });
    }
    const replaySamples = [];
    let replayTokens = 0;
    let replayMessages = 0;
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
        'direct-session',
        '--limit',
        '50',
        '--max-bytes',
        '65536',
        ...(cursor ? ['--cursor', cursor] : []),
      ];
      const result = await cli(args);
      replaySamples.push(result.ms);
      replayTokens += tokenEncoding.encode(result.stdout).length;
      const page = JSON.parse(result.stdout);
      if (!Array.isArray(page.messages)) throw new Error('replay page has no messages array');
      replayMessages += page.messages.length;
      lastId = page.messages.at(-1)?.id ?? lastId;
      cursor = page.next_cursor;
      if (page.has_more && !cursor) throw new Error('replay has more rows but no cursor');
      if (!page.has_more) break;
    } while (replaySamples.length < Math.ceil((options.history + options.runs + 1) / 50) + 10);
    const expectedDirectMessages = options.history + options.runs + 1;
    if (replayMessages !== expectedDirectMessages || !lastId) {
      throw new Error(
        `replay returned ${replayMessages}; expected ${expectedDirectMessages} direct messages`,
      );
    }
    const retrieved = await cli([
      'read',
      lastId,
      '--as',
      'direct',
      '--cli',
      'claude',
      '--session',
      'direct-session',
    ]);
    if (!retrieved.stdout.includes('required-fact-'))
      throw new Error('stable-ID retrieval lost the required fact');
    record('replay-10k-history-cli', {
      samples: replaySamples,
      counters: {
        history: options.history,
        replayMessages,
        stableIdRetrieved: true,
        requiredFactRetained: true,
      },
      resources: { inputTokens: replayTokens, tokenizer: 'cl100k_base' },
    });

    const ack = await cli([
      'ack',
      lastId,
      '--as',
      'direct',
      '--cli',
      'claude',
      '--session',
      'direct-session',
      '--json',
    ]);
    if (!ack.stdout.trim()) throw new Error('ack returned no receipt');
    record('ack-cli', { samples: [ack.ms], counters: { acknowledged: true } });

    const persisted = deliveryCount(lastId, 'direct');
    if (persisted !== 0) throw new Error('ack was not durable in the isolated store');
    fixture.relay.stop();
    node.close();
    const reopened = new modules.MbxNode(home, { host: 'bench-local' });
    const messagePreserved = reopened.store.hasMessage(lastId);
    reopened.close();
    if (!messagePreserved) throw new Error('reopen did not preserve message history');

    return {
      schema: SCHEMA,
      valid: true,
      createdAt: new Date().toISOString(),
      transport: options.transport,
      configuration: options,
      environment: {
        node: process.version,
        platform: platform(),
        arch: arch(),
        cpu: cpus()[0]?.model ?? 'unknown',
        totalMemoryBytes: totalmem(),
        cleoSha,
        agentmbxVersion: agentmbx.version,
        agentmbxSha: agentMbxSha,
      },
      scenarios,
      unmeasured: {
        cloudRelay: 'requires the two-host T928 fixture and an explicitly selected relay',
        childCpu:
          'Node exec does not expose child-resource usage portably; harness CPU is named per scenario',
      },
    };
  } finally {
    tokenEncoding.free();
    fixture.relay.stop();
    try {
      node.close();
    } catch {
      /* already closed after the reopen check */
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2));
    const report = await runBaseline(options);
    const output = JSON.stringify(report, null, 2) + '\n';
    if (options.out) writeFileSync(resolve(options.out), output, { flag: 'wx' });
    process.stdout.write(output);
  } catch (error) {
    const report = {
      schema: SCHEMA,
      valid: false,
      configuration: options,
      error: { message: error instanceof Error ? error.message : String(error) },
    };
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
