/**
 * Compare the built host, trusted Nexus wire module and two tools/list captures.
 * node scripts/check-nexus-catalog.mjs ../cleo-nexus/apps/api/src/mcp/cleo-rpc-wire.ts listings.json [host-entry.js]
 * listings.json contains read and full arrays of native tool names (or MCP tool
 * objects) from the same deployment. No host RPC, credentials or writes.
 * @task T15328
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Explicit differences only. Do not infer remote reachability from a local tool
// name, or expand the connector's allowlist to make a comparison pass.
const discovery = new Set(['admin.tool-tree', 'tasks.claim.show']);
const hostOnly = new Map([
  ...['packet', 'check'].map((op) => ['check.review.' + op, 'review read']),
  ['check.review.verdict', 'review write requiring the reviewer session'],
  ...['status', 'list', 'show', 'find', 'handoff.show', 'briefing.show'].map((op) => [
    'session.' + op,
    'session read',
  ]),
  ...['list', 'fetch', 'search', 'find', 'status'].map((op) => ['docs.' + op, 'document read']),
  ...[
    'find',
    'timeline',
    'fetch',
    'decision.find',
    'pattern.find',
    'learning.find',
    'recent',
    'lessons',
  ].map((op) => ['memory.' + op, 'memory read']),
  ['goal.list', 'project goal read'],
  ...['status', 'progress', 'draft.show'].map((op) => ['goal.' + op, 'goal read']),
]);

function unique(values, label) {
  assert.ok(Array.isArray(values), label + ' must be an array');
  const set = new Set(values);
  assert.equal(set.size, values.length, 'duplicate in ' + label);
  return set;
}

function catalog(list, label) {
  assert.ok(Array.isArray(list), 'missing ' + label + ' listing');
  const names = list.map((entry) => (typeof entry === 'string' ? entry : entry?.name));
  assert.ok(
    names.every((n) => typeof n === 'string' && n.length),
    'invalid tool name',
  );
  const tools = unique(
    names.filter((n) => n.startsWith('cleo_')),
    label,
  );
  assert.ok(tools.size, 'empty ' + label + ' listing');
  return tools;
}

/** Check names and access requirements without invoking the advertised tools. */
export function compareNexusCatalogs(host, wire, listings) {
  const remote = unique(host.CLEO_RPC_REMOTE_OPERATIONS, 'host operations');
  const allowed = unique(wire.CLEO_RPC_REMOTE_OPERATIONS, 'Nexus operations');
  const read = catalog(listings.read, 'read');
  const full = catalog(listings.full, 'full');
  const ops = new Map();
  for (const def of host.exposedOperations()) {
    const key = def.domain + '.' + def.operation;
    if (!remote.has(key)) continue;
    assert.ok(!ops.has(key), 'duplicate remote definition ' + key);
    ops.set(key, def);
  }
  assert.deepEqual(new Set(ops.keys()), remote, 'host allowlist and exposed operations disagree');
  for (const key of [...discovery, ...hostOnly.keys()]) {
    assert.ok(remote.has(key), 'stale classification for ' + key);
  }
  for (const key of allowed) assert.ok(remote.has(key), 'unknown Nexus operation ' + key);
  const names = unique([...ops.values()].map(host.operationToToolName), 'host tool names');
  for (const name of [...read, ...full]) assert.ok(names.has(name), 'unknown hosted tool ' + name);
  const bound = unique(host.CLEO_RPC_SESSION_BOUND_OPERATIONS, 'host session bindings');
  const gaps = [];
  const mutations = new Set();
  const gated = new Set();
  for (const [key, def] of ops) {
    const tool = host.operationToToolName(def);
    const write = def.gateway === 'mutate';
    assert.ok(write || def.gateway === 'query', 'invalid gateway for ' + key);
    assert.equal(read.has(tool), full.has(tool) && !write, 'scope mismatch for ' + tool);
    if (hostOnly.has(key)) {
      assert.ok(!allowed.has(key) && !full.has(tool), 'review newly exposed ' + tool);
      assert.equal(write, key === 'check.review.verdict', 'changed host access for ' + tool);
      // T16332: goal reads act as the calling session too.
      const binds = write || hostOnly.get(key) === 'goal read';
      assert.equal(bound.has(key), binds, 'changed session binding for ' + tool);
    } else if (discovery.has(key)) {
      assert.ok(
        !write && !bound.has(key) && (!full.has(tool) || allowed.has(key)),
        'unapproved discovery ' + tool,
      );
    } else {
      assert.ok(allowed.has(key) && full.has(tool), 'unclassified gap for ' + tool);
    }
    if (allowed.has(key) && write) mutations.add(key);
    if (allowed.has(key) && def.mcpApprovalRequired) gated.add(key);
    if (!full.has(tool)) {
      gaps.push({
        tool,
        kind: hostOnly.get(key) ?? 'discovery read',
        missing: allowed.has(key) ? 'deployment' : 'Nexus allowlist',
      });
    }
  }
  assert.deepEqual(
    unique(wire.CLEO_RPC_MUTATE_OPERATIONS, 'Nexus writes'),
    mutations,
    'mutation scope drift',
  );
  assert.deepEqual(
    unique(wire.CLEO_RPC_APPROVAL_OPERATIONS, 'Nexus approvals'),
    gated,
    'approval drift',
  );
  assert.deepEqual(
    unique(wire.CLEO_RPC_SESSION_BOUND_OPERATIONS, 'Nexus session bindings'),
    new Set([...bound].filter((k) => allowed.has(k))),
    'session binding drift',
  );
  return {
    host: remote.size,
    nexus: allowed.size,
    read: read.size,
    full: full.size,
    writes: mutations.size,
    approvals: [...gated],
    gaps,
  };
}

if (import.meta.main) {
  const [wire, listings, host] = process.argv.slice(2);
  assert.ok(wire && listings, 'Expected trusted cleo-rpc-wire.ts and read/full listings.json');
  const result = compareNexusCatalogs(
    await import(host ? pathToFileURL(host).href : '../packages/runtime/dist/gateway/mcp/index.js'),
    await import(pathToFileURL(wire).href),
    JSON.parse(readFileSync(listings, 'utf8')),
  );
  process.stdout.write(JSON.stringify(result) + '\n');
}
