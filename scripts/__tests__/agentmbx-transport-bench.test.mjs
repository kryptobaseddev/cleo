import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  agentMbxFixtureVersion,
  auditReplay,
  compareScenarios,
  computeArtifactSha256,
  countCl100kTokens,
  isolatedEnv,
  measuredTreeHash,
  percentile,
  prepareAgentMbx,
  summarize,
} from '../bench/agentmbx-transport.mjs';

const BENCH_SCRIPT = fileURLToPath(new URL('../bench/agentmbx-transport.mjs', import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL('../bench/agentmbx-baseline.json', import.meta.url));

function snapshotTree(root) {
  const entries = {};
  const walk = (rel) => {
    const dir = rel ? join(root, rel) : root;
    const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of names) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        entries[childRel] = '<dir>';
        walk(childRel);
      } else if (entry.isFile()) {
        entries[childRel] = readFileSync(join(root, childRel), 'utf8');
      }
    }
  };
  walk('');
  return entries;
}

function createFakeAgentMbxCheckout(checkoutDir) {
  mkdirSync(join(checkoutDir, 'bin'), { recursive: true });
  mkdirSync(join(checkoutDir, 'src'), { recursive: true });
  writeFileSync(
    join(checkoutDir, 'package.json'),
    JSON.stringify({ name: 'agentmbx', version: '0.5.92', type: 'module' }, null, 2),
  );
  writeFileSync(
    join(checkoutDir, 'src', 'envelope.ts'),
    `import { randomUUID } from 'node:crypto';
export function buildEnvelope({ from, to, subject, body, kind }) {
  return {
    id: 'msg-' + randomUUID(),
    ts: new Date().toISOString(),
    from,
    to,
    thread: 'thread-bench',
    subject,
    body,
    kind,
  };
}
`,
  );
  writeFileSync(
    join(checkoutDir, 'src', 'node.ts'),
    `import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function loadState(dbPath) {
  if (!existsSync(dbPath)) return { messages: [], deliveries: [], notified: {}, idempotency: {} };
  return JSON.parse(readFileSync(dbPath, 'utf8'));
}

function saveState(home, state) {
  mkdirSync(home, { recursive: true });
  const dbPath = join(home, 'mbx.db');
  const tmpPath = dbPath + '.' + process.pid + '.tmp';
  const payload = JSON.stringify(state);
  writeFileSync(tmpPath, payload);
  renameSync(tmpPath, dbPath);
  writeFileSync(join(home, 'mbx.db-wal'), payload);
}

export class MbxNode {
  constructor(home) {
    this.home = home;
    this.dbPath = join(home, 'mbx.db');
    saveState(home, loadState(this.dbPath));
    this.store = {
      db: {
        prepare: (sql) => ({
          run: (...args) => {
            const state = this._txState ?? loadState(this.dbPath);
            if (sql.includes('INTO messages')) {
              const [id, ts, from, thread, kind, subject, body] = args;
              state.messages.push({ id, ts, from, thread, kind, subject, body });
            } else if (sql.includes('INTO deliveries')) {
              const [msgId, agent, deliveredState, updatedAt] = args;
              state.deliveries.push({ msg_id: msgId, agent, state: deliveredState, updated_at: updatedAt });
            }
            if (!this._txState) saveState(this.home, state);
          },
        }),
      },
      tx: (fn) => {
        this._txState = loadState(this.dbPath);
        try {
          fn();
          saveState(this.home, this._txState);
        } finally {
          this._txState = null;
        }
      },
    };
  }
  close() {}
}
`,
  );
  writeFileSync(
    join(checkoutDir, 'bin', 'agentmbx.js'),
    `import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

function assertIsolatedEnv() {
  const forbidden = [
    process.env.AGENTMBX_TEST_FORBIDDEN_HOME,
    process.env.AGENTMBX_TEST_FORBIDDEN_MBX_HOME,
  ].filter(Boolean).map((p) => resolve(p));
  for (const key of [
    'HOME',
    'MBX_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
  ]) {
    const val = process.env[key];
    if (!val) continue;
    const resolved = resolve(val);
    for (const bad of forbidden) {
      if (resolved === bad || resolved.startsWith(bad + '/')) {
        process.stderr.write('ISOLATION BREACH: ' + key + '=' + val + '\\n');
        process.exit(88);
      }
    }
  }
}

assertIsolatedEnv();

const home = process.env.MBX_HOME;
if (!home) {
  process.stderr.write('missing MBX_HOME\\n');
  process.exit(2);
}
const dbPath = join(home, 'mbx.db');
const sessionsPath = join(home, 'sessions.json');

function loadState() {
  if (!existsSync(dbPath)) return { messages: [], deliveries: [], notified: {}, idempotency: {} };
  return JSON.parse(readFileSync(dbPath, 'utf8'));
}

function saveState(state) {
  mkdirSync(home, { recursive: true });
  const tmp = dbPath + '.' + process.pid + '.tmp';
  const payload = JSON.stringify(state);
  writeFileSync(tmp, payload);
  renameSync(tmp, dbPath);
  writeFileSync(join(home, 'mbx.db-wal'), payload);
}

function loadSessions() {
  if (!existsSync(sessionsPath)) return {};
  return JSON.parse(readFileSync(sessionsPath, 'utf8'));
}

function saveSessions(sessions) {
  mkdirSync(home, { recursive: true });
  const tmp = sessionsPath + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(sessions));
  renameSync(tmp, sessionsPath);
}

function flag(args, name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const args = process.argv.slice(2);
const cmd = args[0];

if (cmd === 'mcp') {
  let claimed = process.env.MBX_AGENT ?? 'unknown';
  let session = 'sess-' + claimed + '-' + process.pid;
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) + '\\n');
      return;
    }
    if (msg.method === 'tools/call') {
      const tool = msg.params?.name;
      if (tool === 'mbx_identity') {
        claimed = msg.params?.arguments?.name ?? claimed;
        session = 'sess-' + claimed + '-' + process.pid;
        const sessions = loadSessions();
        sessions[session] = claimed;
        saveSessions(sessions);
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { name: claimed } } }) + '\\n');
        return;
      }
      if (tool === 'mbx_whoami') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { name: claimed, harness_session: session } } }) + '\\n');
        return;
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } }) + '\\n');
  });
} else if (cmd === 'send') {
  const state = loadState();
  const key = flag(args, '--idempotency-key');
  if (key && state.idempotency[key]) {
    process.stdout.write(JSON.stringify({ id: state.idempotency[key], duplicate: true }) + '\\n');
    process.exit(0);
  }
  const to = (flag(args, '--to') ?? '').split(',').filter(Boolean);
  const body = flag(args, '-m') ?? '';
  const subject = flag(args, '--subject') ?? '';
  const from = flag(args, '--as') ?? 'sender';
  const id = 'msg-' + randomUUID();
  const now = new Date().toISOString();
  state.messages.push({ id, ts: now, from, thread: 't', kind: 'request', subject, body });
  for (const agent of to) {
    state.deliveries.push({ msg_id: id, agent, state: 'delivered', updated_at: now });
  }
  if (key) state.idempotency[key] = id;
  saveState(state);
  process.stdout.write(JSON.stringify({ id, duplicate: false }) + '\\n');
} else if (cmd === 'inbox') {
  const state = loadState();
  const agent = flag(args, '--as');
  const rows = state.deliveries
    .filter((d) => d.agent === agent)
    .map((d) => {
      const m = state.messages.find((x) => x.id === d.msg_id);
      return { id: d.msg_id, state: d.state, body: m?.body ?? '', subject: m?.subject ?? '' };
    })
    .reverse()
    .slice(0, Number(flag(args, '--limit') ?? 50));
  process.stdout.write(JSON.stringify({ messages: rows }) + '\\n');
} else if (cmd === 'status') {
  const sessions = loadSessions();
  const session = flag(args, '--session');
  const agent = sessions[session] ?? 'unknown';
  const state = loadState();
  const unread = state.deliveries.filter((d) => d.agent === agent && d.state !== 'acked').length;
  process.stdout.write(JSON.stringify({ identity: { name: agent }, unread }) + '\\n');
} else if (cmd === 'hook' && args[1] === 'prompt') {
  const raw = readFileSync(0, 'utf8');
  const input = JSON.parse(raw || '{}');
  const sessions = loadSessions();
  const agent = sessions[input.session_id];
  const state = loadState();
  const unread = state.deliveries.filter((d) => d.agent === agent && d.state !== 'acked').length;
  const lastSeen = state.notified[agent] ?? 0;
  if (unread > lastSeen) {
    state.notified[agent] = unread;
    saveState(state);
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: unread + ' unread message(s)',
        },
      }) + '\\n',
    );
  }
} else if (cmd === 'replay') {
  const state = loadState();
  const agent = flag(args, '--as');
  const limit = Number(flag(args, '--limit') ?? 50);
  const offset = Number(flag(args, '--cursor') ?? 0);
  const all = state.deliveries
    .filter((d) => d.agent === agent)
    .map((d) => state.messages.find((m) => m.id === d.msg_id))
    .filter(Boolean);
  const slice = all.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < all.length;
  process.stdout.write(
    JSON.stringify({
      messages: slice,
      has_more: hasMore,
      next_cursor: hasMore ? String(nextOffset) : null,
    }) + '\\n',
  );
} else if (cmd === 'read') {
  const id = args[1];
  const state = loadState();
  const msg = state.messages.find((m) => m.id === id);
  if (!msg) process.exit(1);
  process.stdout.write(msg.body + '\\n');
} else if (cmd === 'ack') {
  const id = args[1];
  const agent = flag(args, '--as');
  const state = loadState();
  const row = state.deliveries.find((d) => d.msg_id === id && d.agent === agent);
  if (!row) process.exit(1);
  row.state = 'acked';
  saveState(state);
  process.stdout.write(JSON.stringify({ id, state: 'acked' }) + '\\n');
} else {
  process.stderr.write('unknown command: ' + cmd + '\\n');
  process.exit(1);
}
`,
  );
  execFileSync('git', ['init'], { cwd: checkoutDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bench@example.invalid'], {
    cwd: checkoutDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Bench Fixture'], {
    cwd: checkoutDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['add', '.'], { cwd: checkoutDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: checkoutDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: checkoutDir,
    encoding: 'utf8',
  }).trim();
}

describe('AgentMBX baseline statistics', () => {
  it('interpolates percentiles without reordering the recorded samples', () => {
    expect(percentile([10, 20], 0.5)).toBe(15);
    expect(summarize([30, 10, 20])).toMatchObject({
      count: 3,
      p50Ms: 20,
      p95Ms: 29,
      p99Ms: 29.8,
      meanMs: 20,
      messagesPerSecond: 50,
      samplesMs: [30, 10, 20],
    });
  });

  it('computes message throughput from itemCount rather than sample/page count', () => {
    expect(summarize([500, 500], 100)).toMatchObject({
      count: 2,
      meanMs: 500,
      messagesPerSecond: 100,
    });
    expect(() => summarize([10], 0)).toThrow('positive integer');
  });

  it('refuses empty, negative, and non-finite samples', () => {
    expect(() => summarize([])).toThrow('at least one');
    expect(() => summarize([-1])).toThrow('non-negative');
    expect(() => summarize([Number.POSITIVE_INFINITY])).toThrow('non-negative finite');
  });
});

const report = () => JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));

function rehash(value) {
  if (value?.provenance && typeof value.provenance === 'object') {
    value.provenance.artifactSha256 = computeArtifactSha256(value);
  }
  return value;
}

function scaleScenario(value, name, factor) {
  const scenario = value.scenarios[name];
  const isReplay = name === 'replay-10k-history-cli';
  const totalItems = isReplay
    ? scenario.counters.replayMessages
    : scenario.latency.samplesMs.length;
  const steadyItems = isReplay
    ? scenario.counters.replayMessages - scenario.counters.firstPageMessages
    : Math.max(0, scenario.latency.samplesMs.length - 1);

  scenario.latency.samplesMs = scenario.latency.samplesMs.map((sample) => sample * factor);
  Object.assign(scenario.latency, summarize(scenario.latency.samplesMs, totalItems));

  if (scenario.steadyState) {
    scenario.steadyState.samplesMs = scenario.steadyState.samplesMs.map(
      (sample) => sample * factor,
    );
    Object.assign(scenario.steadyState, summarize(scenario.steadyState.samplesMs, steadyItems));
  }
  if (scenario.counters?.notifyLatency) {
    scenario.counters.notifyLatency.samplesMs = scenario.counters.notifyLatency.samplesMs.map(
      (sample) => sample * factor,
    );
    Object.assign(
      scenario.counters.notifyLatency,
      summarize(scenario.counters.notifyLatency.samplesMs),
    );
  }
  if (Array.isArray(scenario.warmupSamplesMs) && scenario.warmupSamplesMs.length > 0) {
    scenario.warmupSamplesMs = scenario.warmupSamplesMs.map(
      (sample) => Math.round(sample * factor * 1000) / 1000,
    );
    scenario.coldStartMs = scenario.warmupSamplesMs[0];
  } else {
    scenario.coldStartMs = scenario.latency.samplesMs[0];
  }
  rehash(value);
}

describe('AgentMBX sandbox isolation', () => {
  it('keeps fixture defaults and accepts an explicit fixture version', () => {
    const prior = process.env.AGENTMBX_FIXTURE_VERSION;
    try {
      delete process.env.AGENTMBX_FIXTURE_VERSION;
      expect(agentMbxFixtureVersion(false)).toBe('0.5.92');
      expect(agentMbxFixtureVersion(true)).toBe('0.5.99');
      process.env.AGENTMBX_FIXTURE_VERSION = '0.5.100';
      expect(agentMbxFixtureVersion(false)).toBe('0.5.100');
      expect(agentMbxFixtureVersion(true)).toBe('0.5.100');
      process.env.AGENTMBX_FIXTURE_VERSION = '';
      expect(agentMbxFixtureVersion(false)).toBe('0.5.92');
      expect(agentMbxFixtureVersion(true)).toBe('0.5.99');
    } finally {
      if (prior === undefined) delete process.env.AGENTMBX_FIXTURE_VERSION;
      else process.env.AGENTMBX_FIXTURE_VERSION = prior;
    }
  });

  it('does not inherit the parent Claude config into an isolated fixture', () => {
    const prior = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = '/live/claude/config';
      const env = isolatedEnv('/fixture/home', '/fixture/mbx');
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(env.HOME).toBe('/fixture/home');
      expect(env.MBX_HOME).toBe('/fixture/mbx');
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prior;
    }
  });

  it('T15895: strips session and harness identity env vars while keeping HOME and MBX_HOME', () => {
    const leaked = {
      CLAUDE_CODE_SESSION_ID: 'claude-live-session',
      CLEO_SESSION_ID: 'ses_live_123',
      CLEO_AGENT_ID: 'live-agent@macbook',
      CODEX_HOME: '/live/codex',
      KIMI_SESSION_ID: 'kimi-live-session',
      KIMI_API_KEY: 'kimi-secret',
    };
    const prior = Object.fromEntries(Object.keys(leaked).map((k) => [k, process.env[k]]));
    try {
      for (const [k, v] of Object.entries(leaked)) process.env[k] = v;
      const env = isolatedEnv('/fixture/home', '/fixture/mbx');
      for (const k of Object.keys(leaked)) {
        expect(env[k], k).toBeUndefined();
      }
      expect(env.HOME).toBe('/fixture/home');
      expect(env.MBX_HOME).toBe('/fixture/mbx');
    } finally {
      for (const [k, v] of Object.entries(prior)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('installs locked checkout dependencies and ignores divergent node_modules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-checkout-dependencies-'));
    const checkout = join(root, 'checkout');
    const dependency = join(root, 'dependency');
    createFakeAgentMbxCheckout(checkout);
    mkdirSync(dependency, { recursive: true });
    writeFileSync(
      join(dependency, 'package.json'),
      JSON.stringify({ name: 'fixture-dependency', version: '1.0.0', type: 'module' }),
    );
    const [packed] = JSON.parse(
      execFileSync('npm', ['pack', dependency, '--pack-destination', root, '--json'], {
        encoding: 'utf8',
      }),
    );
    const packageJsonPath = join(checkout, 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    packageJson.devDependencies = {
      'fixture-dependency': `file:${join(root, packed.filename)}`,
    };
    writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
    execFileSync(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=true'],
      { cwd: checkout, stdio: 'ignore' },
    );
    const prior = {
      checkout: process.env.AGENTMBX_CHECKOUT,
      packageLock: process.env.npm_config_package_lock,
    };
    try {
      process.env.AGENTMBX_CHECKOUT = checkout;
      process.env.npm_config_package_lock = 'false';
      const first = await prepareAgentMbx(join(root, 'sandbox'));
      expect(
        existsSync(join(first.root, 'node_modules', 'fixture-dependency', 'package.json')),
      ).toBe(true);
      const second = await prepareAgentMbx(join(root, 'other-sandbox'));
      writeFileSync(
        join(first.root, 'node_modules', 'fixture-dependency', 'divergent.txt'),
        'not part of the measured source',
      );
      expect(measuredTreeHash(first.root)).toBe(first.measuredTreeSha256);
      expect(measuredTreeHash(second.root)).toBe(second.measuredTreeSha256);
      expect(second.measuredTreeSha256).toBe(first.measuredTreeSha256);
      expect(
        existsSync(join(second.root, 'node_modules', 'fixture-dependency', 'divergent.txt')),
      ).toBe(false);
    } finally {
      if (prior.checkout === undefined) delete process.env.AGENTMBX_CHECKOUT;
      else process.env.AGENTMBX_CHECKOUT = prior.checkout;
      if (prior.packageLock === undefined) delete process.env.npm_config_package_lock;
      else process.env.npm_config_package_lock = prior.packageLock;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a checkout dependency without lockfile integrity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-unlocked-dependency-'));
    const checkout = join(root, 'checkout');
    const dependency = join(root, 'dependency');
    createFakeAgentMbxCheckout(checkout);
    mkdirSync(dependency, { recursive: true });
    writeFileSync(
      join(dependency, 'package.json'),
      JSON.stringify({ name: 'fixture-dependency', version: '1.0.0', type: 'module' }),
    );
    const packageJsonPath = join(checkout, 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    packageJson.devDependencies = { 'fixture-dependency': `file:${dependency}` };
    writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
    execFileSync(
      'npm',
      ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=true'],
      { cwd: checkout, stdio: 'ignore' },
    );
    const prior = process.env.AGENTMBX_CHECKOUT;
    try {
      process.env.AGENTMBX_CHECKOUT = checkout;
      await expect(prepareAgentMbx(join(root, 'sandbox'))).rejects.toThrow(
        'checkout dependencies without lockfile integrity: ../dependency, node_modules/fixture-dependency',
      );
    } finally {
      if (prior === undefined) delete process.env.AGENTMBX_CHECKOUT;
      else process.env.AGENTMBX_CHECKOUT = prior;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a lockfileVersion 1 checkout dependency', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-lockfile-v1-'));
    const checkout = join(root, 'checkout');
    createFakeAgentMbxCheckout(checkout);
    const packageJsonPath = join(checkout, 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    packageJson.devDependencies = { 'fixture-dependency': 'file:../dependency' };
    writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2));
    writeFileSync(
      join(checkout, 'package-lock.json'),
      JSON.stringify({
        name: 'agentmbx',
        version: '0.5.92',
        lockfileVersion: 1,
        dependencies: {
          'fixture-dependency': { version: 'file:../dependency' },
        },
      }),
    );
    const prior = process.env.AGENTMBX_CHECKOUT;
    try {
      process.env.AGENTMBX_CHECKOUT = checkout;
      await expect(prepareAgentMbx(join(root, 'sandbox'))).rejects.toThrow(
        'checkout dependencies require package-lock.json lockfileVersion >= 2',
      );
    } finally {
      if (prior === undefined) delete process.env.AGENTMBX_CHECKOUT;
      else process.env.AGENTMBX_CHECKOUT = prior;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('copies the pinned checkout without invoking the CLI or changing the real HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-baseline-isolation-'));
    const checkout = join(root, 'checkout');
    const realHome = join(root, 'real-home');
    mkdirSync(checkout, { recursive: true });
    mkdirSync(realHome, { recursive: true });
    writeFileSync(
      join(checkout, 'package.json'),
      JSON.stringify({ name: 'agentmbx', version: '0.5.92' }),
    );
    for (const directory of ['bin', 'dist', 'src']) mkdirSync(join(checkout, directory));
    const sentinel = join(realHome, 'mailbox-sentinel');
    writeFileSync(sentinel, 'unchanged');
    const prior = { HOME: process.env.HOME, AGENTMBX_CHECKOUT: process.env.AGENTMBX_CHECKOUT };
    try {
      process.env.HOME = realHome;
      process.env.AGENTMBX_CHECKOUT = checkout;
      const prepared = await prepareAgentMbx(join(root, 'sandbox'));
      expect(prepared.root).toBe(join(root, 'sandbox', 'agentmbx'));
      expect(prepared.version).toBe('0.5.92');
      expect(prepared.measuredTreeSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(prepared.root, 'package.json'), 'utf8')).toContain('0.5.92');
      expect(readFileSync(sentinel, 'utf8')).toBe('unchanged');
      expect(prepared.sourceRoot).toBe(checkout);
    } finally {
      if (prior.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = prior.HOME;
      if (prior.AGENTMBX_CHECKOUT === undefined) delete process.env.AGENTMBX_CHECKOUT;
      else process.env.AGENTMBX_CHECKOUT = prior.AGENTMBX_CHECKOUT;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps real HOME, live MBX_HOME, and global PATH binary untouched across a full benchmark run', () => {
    const root = mkdtempSync(join(tmpdir(), 'agentmbx-full-run-isolation-'));
    const checkout = join(root, 'checkout');
    const realHome = join(root, 'real-home');
    const trapMbxHome = join(root, 'live-mbx-home');
    const trapBinDir = join(root, 'trap-bin');
    const trapCallLog = join(root, 'global-agentmbx-called.log');
    try {
      const checkoutHead = createFakeAgentMbxCheckout(checkout);
      mkdirSync(join(realHome, '.mbx'), { recursive: true });
      mkdirSync(join(realHome, '.agentmbx'), { recursive: true });
      mkdirSync(join(realHome, '.claude', 'sessions'), { recursive: true });
      mkdirSync(join(realHome, '.config', 'agentmbx'), { recursive: true });
      mkdirSync(join(realHome, '.local', 'share', 'agentmbx'), { recursive: true });
      writeFileSync(join(realHome, 'mailbox-sentinel'), 'unchanged');
      writeFileSync(join(realHome, '.mbx', 'mbx.db'), 'live-home-db');
      writeFileSync(join(realHome, '.agentmbx', 'sentinel'), 'live-agentmbx');
      writeFileSync(join(realHome, '.claude', 'sessions', 'live.json'), '{"live":true}');
      writeFileSync(join(realHome, '.config', 'agentmbx', 'sentinel'), 'live-config');
      writeFileSync(join(realHome, '.local', 'share', 'agentmbx', 'sentinel'), 'live-data');

      mkdirSync(trapMbxHome, { recursive: true });
      writeFileSync(join(trapMbxHome, 'mbx.db'), 'live-mbx-home-db');

      mkdirSync(trapBinDir, { recursive: true });
      const trapBin = join(trapBinDir, 'agentmbx');
      writeFileSync(trapBin, `#!/bin/sh\necho "CALLED:$*" > "${trapCallLog}"\nexit 99\n`);
      chmodSync(trapBin, 0o755);

      const beforeHome = snapshotTree(realHome);
      const beforeMbx = snapshotTree(trapMbxHome);

      let stdout;
      try {
        stdout = execFileSync(
          process.execPath,
          [
            BENCH_SCRIPT,
            '--runs',
            '2',
            '--warmup-runs',
            '1',
            '--payload-bytes',
            '128',
            '--backlog',
            '2',
            '--history',
            '4',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              HOME: realHome,
              XDG_CONFIG_HOME: join(realHome, '.config'),
              XDG_DATA_HOME: join(realHome, '.local', 'share'),
              XDG_STATE_HOME: join(realHome, '.local', 'state'),
              XDG_CACHE_HOME: join(realHome, '.cache'),
              MBX_HOME: trapMbxHome,
              PATH: `${trapBinDir}:${process.env.PATH ?? ''}`,
              AGENTMBX_CHECKOUT: checkout,
              AGENTMBX_TEST_FORBIDDEN_HOME: resolve(realHome),
              AGENTMBX_TEST_FORBIDDEN_MBX_HOME: resolve(trapMbxHome),
              CLEO_RUN_CLASS: 'test-run',
              CLEO_ADMISSION: 'test-admission-receipt-001',
            },
          },
        );
      } catch (error) {
        throw new Error(
          `full benchmark failed: stdout=${error?.stdout ?? ''}; stderr=${error?.stderr ?? ''}`,
          { cause: error },
        );
      }

      expect(existsSync(trapCallLog)).toBe(false);
      expect(snapshotTree(realHome)).toEqual(beforeHome);
      expect(snapshotTree(trapMbxHome)).toEqual(beforeMbx);

      const output = JSON.parse(stdout);
      expect(output.valid).toBe(true);
      expect(output.environment.agentmbxSource).toBe('git-checkout');
      expect(output.environment.agentmbxSha).toBe(checkoutHead);
      expect(output.provenance.governorClass).toBe('test-run');
      expect(output.provenance.receiptId).toBe('test-admission-receipt-001');
      expect(output.provenance.artifactSha256).toBe(computeArtifactSha256(output));
      for (const name of [
        'local-direct-cli',
        'local-group-cli',
        'inbox-1k-unread-cli',
        'status-1k-unread-cli',
        'replay-10k-history-cli',
      ]) {
        expect(output.scenarios[name].warmupRunsExecuted).toBe(1);
        expect(output.scenarios[name].warmupSamplesMs).toHaveLength(1);
      }
      expect(output.scenarios['ack-cli'].warmupRunsExecuted).toBe(0);
      expect(output.scenarios['restart-recovery-cli'].warmupRunsExecuted).toBe(0);
      expect(output.scenarios['replay-10k-history-cli'].counters.replayMessages).toBe(8);

      const selfCompare = compareScenarios(output, structuredClone(output));
      expect(selfCompare['local-direct-cli'].p95Speedup).toBe(1);
      expect(selfCompare['replay-10k-history-cli'].p95Speedup).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('AgentMBX replay audit', () => {
  const expected = new Map([
    ['m1', 'required-fact-1'],
    ['m2', 'required-fact-2'],
  ]);

  it('verifies every stable ID and exact required fact', () => {
    expect(
      auditReplay(
        [
          { id: 'm1', body: 'required-fact-1' },
          { id: 'm2', body: 'required-fact-2' },
        ],
        expected,
      ),
    ).toEqual({ stableIdsVerified: 2, exactBodiesVerified: 2 });
  });

  it('fails when one ID is dropped, duplicated, unknown, or changed', () => {
    expect(() => auditReplay([{ id: 'm1', body: 'required-fact-1' }], expected)).toThrow(
      'dropped 1 message',
    );
    expect(() =>
      auditReplay(
        [
          { id: 'm1', body: 'required-fact-1' },
          { id: 'm1', body: 'required-fact-1' },
        ],
        expected,
      ),
    ).toThrow('duplicated m1');
    expect(() =>
      auditReplay(
        [
          { id: 'm1', body: 'wrong' },
          { id: 'm2', body: 'required-fact-2' },
        ],
        expected,
      ),
    ).toThrow('changed required content');
    expect(() => auditReplay([{ id: 'unknown', body: 'x' }], expected)).toThrow('unknown');
  });
});

describe('AgentMBX baseline comparison', () => {
  it('counts exact cl100k tokens independently per replay page in parallel', async () => {
    const texts = ['hello', 'required-fact-1', 'group message', 'stable id retrieval'];
    const encoding = await import('js-tiktoken').then((module) =>
      module.getEncoding('cl100k_base'),
    );
    expect(await countCl100kTokens(texts)).toEqual(
      texts.map((text) => encoding.encode(text).length),
    );
  });

  it('reports p95 and p50 changes for an identical workload', () => {
    const before = report();
    const candidate = report();
    scaleScenario(candidate, 'local-direct-cli', 0.01);
    const comparison = compareScenarios(before, candidate)['local-direct-cli'];
    expect(comparison.baselineP95Ms).toBe(before.scenarios['local-direct-cli'].latency.p95Ms);
    expect(comparison.candidateP95Ms).toBe(candidate.scenarios['local-direct-cli'].latency.p95Ms);
    expect(comparison.p95Speedup).toBeGreaterThan(99.9);
    expect(comparison.p95Speedup).toBeLessThan(100.1);
  });

  it('permits an explicit transport-only comparison with per-scenario transport receipts', () => {
    const baseline = report();
    const candidate = report();
    candidate.transport = 'mbxrpc1-pooled';
    candidate.configuration.transport = 'mbxrpc1-pooled';
    candidate.scenarios['local-direct-cli'].transport = 'mbxrpc1-pooled';
    scaleScenario(candidate, 'local-direct-cli', 0.1);
    const comparison = compareScenarios(baseline, candidate, {
      allowTransportChange: true,
    })['local-direct-cli'];
    expect(comparison).toMatchObject({
      baselineTransport: 'cli',
      candidateTransport: 'mbxrpc1-pooled',
      p95Speedup: 10,
    });
    candidate.configuration.runs += 1;
    rehash(candidate);
    expect(() => compareScenarios(baseline, candidate, { allowTransportChange: true })).toThrow(
      'workloads differ',
    );
  });

  it('refuses comparisons across transports or differing measured paths', () => {
    const baseline = report();
    const socketCandidate = report();
    socketCandidate.transport = 'socket';
    socketCandidate.configuration.transport = 'socket';
    scaleScenario(socketCandidate, 'local-direct-cli', 0.1);
    expect(() => compareScenarios(baseline, socketCandidate)).toThrow(
      /cannot compare across transports \(cli vs socket\)/,
    );

    const mismatchedTransport = report();
    mismatchedTransport.configuration.transport = 'socket';
    rehash(mismatchedTransport);
    expect(() => compareScenarios(baseline, mismatchedTransport)).toThrow(
      /declare a consistent transport/,
    );

    const differentConnector = report();
    differentConnector.environment.notifyConnectorPath = 'direct-socket-push';
    differentConnector.scenarios['local-direct-cli'].counters.notifyConnectorPath =
      'direct-socket-push';
    rehash(differentConnector);
    expect(() => compareScenarios(baseline, differentConnector)).toThrow('workloads differ');

    const differentRetryScope = report();
    differentRetryScope.scenarios['local-direct-cli'].counters.retryScope = 'remote-dedupe';
    rehash(differentRetryScope);
    expect(() => compareScenarios(baseline, differentRetryScope)).toThrow('measured path differs');
  });

  it('refuses invalid, missing, zero-latency, or different-workload comparisons', () => {
    expect(() => compareScenarios({ ...report(), valid: false }, report())).toThrow('both reports');
    expect(() => compareScenarios(report(), rehash({ ...report(), scenarios: {} }))).toThrow(
      'missing',
    );
    const zero = report();
    zero.scenarios['local-direct-cli'].latency.p95Ms = 0;
    rehash(zero);
    expect(() => compareScenarios(report(), zero)).toThrow(/p95|samples/);
    const different = report();
    different.configuration.runs = 3;
    rehash(different);
    expect(() => compareScenarios(report(), different)).toThrow('workloads differ');
    const otherHardware = report();
    otherHardware.environment.cpu = 'other';
    otherHardware.provenance.hardware = `other (${otherHardware.environment.totalMemoryBytes} bytes RAM)`;
    rehash(otherHardware);
    expect(() => compareScenarios(report(), otherHardware)).toThrow('hardware/runtime differ');
  });

  it('validates checked-in artifact provenance, warm-up execution, and message-based replay throughput', () => {
    const artifact = report();
    expect(artifact.provenance.governorClass).toBe('test-run');
    expect(typeof artifact.provenance.receiptId).toBe('string');
    expect(artifact.provenance.receiptId.length).toBeGreaterThan(0);
    expect(artifact.provenance.command).toContain('cleo run --wait --class test --');
    expect(artifact.provenance.commit).toBe(artifact.environment.cleoSha);
    expect(artifact.provenance.artifactSha256).toBe(computeArtifactSha256(artifact));

    for (const name of [
      'local-direct-cli',
      'local-group-cli',
      'inbox-1k-unread-cli',
      'status-1k-unread-cli',
      'replay-10k-history-cli',
    ]) {
      expect(artifact.scenarios[name].warmupRunsExecuted).toBe(artifact.configuration.warmupRuns);
      expect(artifact.scenarios[name].warmupSamplesMs).toHaveLength(
        artifact.configuration.warmupRuns,
      );
    }

    const replay = artifact.scenarios['replay-10k-history-cli'];
    const totalReplayMs = replay.latency.samplesMs.reduce((sum, n) => sum + n, 0);
    const expectedMps = (replay.counters.replayMessages * 1000) / totalReplayMs;
    expect(replay.latency.messagesPerSecond).toBeCloseTo(expectedMps, 1);
    expect(replay.latency.messagesPerSecond).toBeGreaterThan(10);

    const comparison = compareScenarios(artifact, structuredClone(artifact));
    expect(comparison['local-direct-cli'].p95Speedup).toBe(1);
    expect(comparison['local-group-cli'].p95Speedup).toBe(1);
    expect(comparison['replay-10k-history-cli'].p95Speedup).toBe(1);
  });

  it('rejects false speedups with inconsistent delivery, replay, notification, warm-up, checkout, provenance, or floor evidence', () => {
    const artifact = report();
    const tampered = (change) => {
      const candidate = structuredClone(artifact);
      for (const name of Object.keys(candidate.scenarios)) scaleScenario(candidate, name, 0.5);
      change(candidate);
      rehash(candidate);
      return candidate;
    };
    const cases = [
      {
        want: /delivery, loss/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].counters.messageLoss = 1;
          candidate.scenarios['local-direct-cli'].counters.delivered = 9;
        },
      },
      {
        want: /retry-scope|delivery, loss/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters;
        },
      },
      {
        want: /token evidence/,
        change: (candidate) => {
          candidate.scenarios['replay-10k-history-cli'].counters.stableIdsVerified = 0;
        },
      },
      {
        want: /messagesPerSecond does not match/,
        change: (candidate) => {
          const replay = candidate.scenarios['replay-10k-history-cli'];
          const totalMs = replay.latency.samplesMs.reduce((sum, n) => sum + n, 0);
          replay.latency.messagesPerSecond =
            Math.round(((replay.latency.count * 1000) / totalMs) * 1000) / 1000;
        },
      },
      {
        want: /warm-up evidence/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].warmupRunsExecuted = 0;
        },
      },
      {
        want: /provenance metadata is incomplete/,
        change: (candidate) => {
          candidate.environment.agentmbxSource = 'declared-checkout';
          candidate.environment.agentmbxSha = 'a'.repeat(40);
        },
      },
      {
        want: /AgentMBX HEAD/,
        change: (candidate) => {
          candidate.environment.agentmbxSource = 'git-checkout';
          candidate.environment.agentmbxSha = null;
        },
      },
      {
        want: /notification|sample count/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters.notifyLatency;
        },
      },
      {
        want: /cloudRelay/,
        change: (candidate) => {
          delete candidate.unmeasured.cloudRelay;
        },
      },
      {
        want: /edge/,
        change: (candidate) => {
          candidate.unmeasured.edge.networkFloorMs = 'unknown';
        },
      },
      {
        want: /p95Ms does not match/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].latency.p95Ms /= 2;
        },
      },
      {
        want: /at least one/,
        change: (candidate) => {
          candidate.scenarios['local-direct-cli'].latency.samplesMs = [];
        },
      },
      {
        want: /token evidence/,
        change: (candidate) => {
          candidate.scenarios['replay-10k-history-cli'].resources.inputTokens = -1;
        },
      },
      {
        want: /backlog evidence/,
        change: (candidate) => {
          candidate.scenarios['inbox-1k-unread-cli'].counters.backlog = 0;
        },
      },
      {
        want: /meanMs is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-direct-cli'].counters.notifyLatency.meanMs;
        },
      },
      {
        want: /local-group-cli p95Ms is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-group-cli'].latency.p95Ms;
        },
      },
      {
        want: /cold start is not finite/,
        change: (candidate) => {
          delete candidate.scenarios['local-group-cli'].coldStartMs;
        },
      },
      {
        want: /steady-state samples do not align/,
        change: (candidate) => {
          const steady = candidate.scenarios['local-direct-cli'].steadyState;
          steady.samplesMs = steady.samplesMs.map((sample) => sample * 0.5);
          Object.assign(steady, summarize(steady.samplesMs));
        },
      },
    ];
    for (const { change, want } of cases) {
      expect(() => compareScenarios(artifact, tampered(change))).toThrow(want);
    }

    const unhashedTamper = structuredClone(artifact);
    unhashedTamper.scenarios['local-direct-cli'].counters.retryScope = 'local-send-idempotency-key';
    unhashedTamper.provenance.command = 'tampered-command';
    expect(() => compareScenarios(artifact, unhashedTamper)).toThrow(
      /artifactSha256 does not match/,
    );

    const p95Only = structuredClone(artifact);
    p95Only.scenarios['local-direct-cli'].latency.p95Ms /= 2;
    rehash(p95Only);
    expect(() => compareScenarios(artifact, p95Only)).toThrow(/p95Ms does not match/);
    for (const field of ['node', 'platform', 'arch', 'cpu', 'totalMemoryBytes']) {
      const beforeMissing = structuredClone(artifact);
      const candidateMissing = structuredClone(artifact);
      delete beforeMissing.environment[field];
      delete candidateMissing.environment[field];
      rehash(beforeMissing);
      rehash(candidateMissing);
      expect(() => compareScenarios(beforeMissing, candidateMissing)).toThrow(/environment/);
    }
    const beforeNoDurability = structuredClone(artifact);
    const candidateNoDurability = structuredClone(artifact);
    delete beforeNoDurability.configuration.durability;
    delete candidateNoDurability.configuration.durability;
    rehash(beforeNoDurability);
    rehash(candidateNoDurability);
    expect(() => compareScenarios(beforeNoDurability, candidateNoDurability)).toThrow(
      'configuration durability is required',
    );
    const before = structuredClone(artifact);
    delete before.scenarios['replay-10k-history-cli'];
    rehash(before);
    const candidate = structuredClone(artifact);
    delete candidate.scenarios['replay-10k-history-cli'];
    rehash(candidate);
    expect(() => compareScenarios(before, candidate)).toThrow(
      'missing required scenario replay-10k-history-cli',
    );
  });

  it('rejects every deleted leaf from an otherwise valid faster artifact', () => {
    const artifact = report();
    const paths = [];
    const walk = (value, path = []) => {
      if (!value || typeof value !== 'object') {
        paths.push(path);
        return;
      }
      for (const key of Object.keys(value)) walk(value[key], [...path, key]);
    };
    walk(artifact);
    expect(paths.length).toBeGreaterThan(600);
    for (const path of paths) {
      const candidate = structuredClone(artifact);
      scaleScenario(candidate, 'local-direct-cli', 0.5);
      let target = candidate;
      for (const key of path.slice(0, -1)) target = target[key];
      delete target[path.at(-1)];
      if (!(path.length === 2 && path[0] === 'provenance' && path[1] === 'artifactSha256')) {
        rehash(candidate);
      }
      expect(() => compareScenarios(artifact, candidate)).toThrow();
    }
  });

  it('accepts a measured cloud floor as an alternative to an unavailable gap', () => {
    const artifact = report();
    const before = structuredClone(artifact);
    const candidate = structuredClone(artifact);
    for (const value of [before, candidate]) {
      delete value.unmeasured.cloudRelay;
      const cloud = structuredClone(value.scenarios['local-direct-cli']);
      cloud.counters.networkFloorMs = 1.5;
      value.scenarios['cloud-direct-cli'] = cloud;
      rehash(value);
    }
    expect(compareScenarios(before, candidate)['cloud-direct-cli'].p95Speedup).toBe(1);
  });
});
