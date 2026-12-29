/**
 * Compare the built host, trusted Nexus wire module and three tools/list captures.
 * node scripts/check-nexus-catalog.mjs ../cleo-nexus/apps/api/src/mcp/cleo-rpc-wire.ts listings.json [host-entry.js]
 * listings.json contains arrays of names or MCP tool objects from one deployment:
 * read (cleo:read only), context (cleo:context:read only), full (both plus
 * cleo:write). Discovery alone cannot prove that a host will execute a call.
 * @task T15992
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Explicit differences only. Do not infer remote reachability from a local tool
// name, or expand the connector's allowlist to make a comparison pass.
const discovery = new Set(['admin.tool-tree', 'tasks.claim.show']);
const reviewer = 'check.review.verdict';
const contextReads = new Set([
  'check.review.packet',
  'check.review.check',
  ...['status', 'list', 'show', 'find', 'handoff.show', 'briefing.show'].map(
    (op) => 'session.' + op,
  ),
  ...['list', 'fetch', 'search', 'find', 'status'].map((op) => 'docs.' + op),
  ...[
    'find',
    'timeline',
    'fetch',
    'decision.find',
    'pattern.find',
    'learning.find',
    'recent',
    'lessons',
  ].map((op) => 'memory.' + op),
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
  const context = catalog(listings.context, 'context');
  const full = catalog(listings.full, 'full');
  const ops = new Map();
  for (const def of host.exposedOperations()) {
    const key = def.domain + '.' + def.operation;
    if (!remote.has(key)) continue;
    assert.ok(!ops.has(key), 'duplicate remote definition ' + key);
    ops.set(key, def);
  }
  assert.deepEqual(new Set(ops.keys()), remote, 'host allowlist and exposed operations disagree');
  for (const key of [...discovery, ...contextReads, reviewer]) {
    assert.ok(remote.has(key), 'stale classification for ' + key);
  }
  for (const key of allowed) assert.ok(remote.has(key), 'unknown Nexus operation ' + key);
  const names = unique([...ops.values()].map(host.operationToToolName), 'host tool names');
  for (const name of [...read, ...context, ...full]) {
    assert.ok(names.has(name), 'unknown hosted tool ' + name);
  }
  const bound = unique(host.CLEO_RPC_SESSION_BOUND_OPERATIONS, 'host session bindings');
  const gaps = [];
  const mutations = new Set();
  const gated = new Set();
  for (const [key, def] of ops) {
    const tool = host.operationToToolName(def);
    const write = def.gateway === 'mutate';
    assert.ok(write || def.gateway === 'query', 'invalid gateway for ' + key);
    const scoped = contextReads.has(key);
    if (!write && /^(?:memory|session|docs|check\.review)\./.test(key)) {
      assert.ok(scoped, 'unclassified context read ' + key);
    }
    assert.equal(context.has(tool), scoped, 'context scope mismatch for ' + tool);
    assert.equal(read.has(tool), !write && !scoped, 'read scope mismatch for ' + tool);
    if (key === reviewer) {
      assert.ok(write && bound.has(key), 'changed reviewer access for ' + tool);
      assert.ok(!allowed.has(key) && !full.has(tool), 'review newly exposed ' + tool);
      gaps.push({
        tool,
        kind: 'review write requiring the reviewer session',
        missing: 'Nexus allowlist',
      });
      continue;
    }
    if (scoped || discovery.has(key)) {
      assert.ok(!write && !bound.has(key), 'changed read access for ' + tool);
    }
    assert.ok(allowed.has(key), 'unclassified Nexus omission for ' + tool);
    assert.ok(full.has(tool), 'unclassified deployment gap for ' + tool);
    if (write) mutations.add(key);
    if (def.mcpApprovalRequired) gated.add(key);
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
    context: context.size,
    full: full.size,
    writes: mutations.size,
    approvals: [...gated],
    gaps,
  };
}

if (import.meta.main) {
  const [wire, listings, host] = process.argv.slice(2);
  assert.ok(
    wire && listings,
    'Expected trusted cleo-rpc-wire.ts and read/context/full listings.json',
  );
  const result = compareNexusCatalogs(
    await import(host ? pathToFileURL(host).href : '../packages/runtime/dist/gateway/mcp/index.js'),
    await import(pathToFileURL(wire).href),
    JSON.parse(readFileSync(listings, 'utf8')),
  );
  process.stdout.write(JSON.stringify(result) + '\n');
}
