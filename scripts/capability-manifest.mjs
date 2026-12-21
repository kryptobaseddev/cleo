/**
 * T15399 · Protect the identities an agent can discover after an upgrade.
 * Build first. Run node scripts/capability-manifest.mjs [--base <ref>] [--write].
 * Additions are reported until --write pins them. Keep retired IDs and add
 * retirements["facet:name"] = { task: "T123", reason: "...", successor: "facet:name" }.
 * Presence is not proof of equivalent behavior, authorization or cloud deployment.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bundledScripts } from './lint-arch-gate-parity.mjs';
import { loadGlobalFlags } from './lint-injection-commands.mjs';

const root = resolve(import.meta.dirname, '..');
const snapshot = 'scripts/bench/capabilities.json';
const read = (name) => readFileSync(resolve(root, name), 'utf8');

async function toolTree() {
  const { allocateScratch, releaseScratch } = await import('../packages/core/dist/paths.js');
  const dir = allocateScratch({ owner: 'ci', purpose: 'capability-manifest' });
  try {
    // CLI startup requires a project even for ops. Never inherit the caller's store or session.
    const cwd = resolve(dir, 'project');
    mkdirSync(cwd);
    mkdirSync(resolve(cwd, '.git'));
    mkdirSync(resolve(cwd, '.cleo'));
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        [
          resolve(root, 'packages/cleo/dist/cli/index.js'),
          'ops',
          '--tree',
          '--detail',
          'full',
          '--full',
        ],
        {
          cwd,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: 60_000,
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            CI: 'true',
            CLEO_DISABLE_AUTO_SYNC: '1',
            CLEO_WARM: '0',
          },
        },
      ),
    );
    if (
      !result.success ||
      result.data?.schema !== 'cleo.tool-tree/v1' ||
      result.data.detail !== 'full'
    ) {
      throw new Error('Expected a full cleo.tool-tree/v1');
    }
    return result.data;
  } finally {
    releaseScratch(dir);
  }
}

/**
 * Emit scoped IDs from a full tool tree, preserving both gateway and command context.
 * @param tree - The built CLI's cleo.tool-tree/v1 payload.
 * @param add - Receives the surface name and its local identifier.
 */
export function treeEntries(tree, add) {
  for (const { path, args } of tree.cli) {
    add('cli', path);
    for (const { name, type, alias = [] } of args) {
      // strict-args also accepts named positionals and negated booleans.
      add('flag', path + ' --' + name);
      if (type === 'positional') {
        add('positional', path + ' ' + name);
        continue;
      }
      if (type === 'boolean') add('flag', path + ' --no-' + name);
      for (const a of [alias].flat()) add('flag', path + (a.length === 1 ? ' -' : ' --') + a);
    }
  }
  for (const op of tree.operations) {
    const key = op.gateway + ' ' + op.key;
    add('operation', key);
    for (const param of op.params) add('parameter', key + ' ' + param.name);
    for (const cli of op.cli ?? []) add('dispatch', cli + ' ' + key);
    if (op.mcpTool) add('mcp', op.mcpTool + ' ' + key);
    if (op.mcpApprovalRequired) add('approval', op.mcpTool);
    if (op.mcpRemote) add('remote', op.mcpTool);
  }
}

async function sdkEntries(add) {
  const { default: ts } = await import('typescript');
  const { Cleo } = await import('../packages/core/dist/cleo.js');
  const { createCleoClient } = await import('../packages/core/dist/gateway-client/index.js');
  const api = Cleo.forProject(root);
  for (const key of Object.getOwnPropertyNames(Cleo)) {
    if (typeof Cleo[key] === 'function') add('sdk', 'Cleo.' + key);
  }
  for (const [ns, desc] of Object.entries(Object.getOwnPropertyDescriptors(Cleo.prototype))) {
    if (desc.get) for (const member of Object.keys(api[ns])) add('sdk', ns + '.' + member);
  }
  for (const stage of api.lifecycle.stages) add('stage', stage);
  const client = createCleoClient({ baseUrl: 'http://localhost' });
  for (const [ns, methods] of Object.entries(client)) {
    for (const [name, fn] of Object.entries(methods)) {
      if (typeof fn === 'function') add('client', ns + '.' + name);
    }
  }

  // Include re-exports and type-only symbols. Wildcards protect the export pattern.
  const paths = new Map();
  for (const [name, target] of Object.entries(
    JSON.parse(read('packages/core/package.json')).exports,
  )) {
    if (name === './internal') continue; // Explicitly private to @cleocode/cleo.
    add('corePath', name);
    if (!name.includes('*')) paths.set(name, resolve(root, 'packages/core', target.types));
  }
  const program = ts.createProgram([...paths.values()], {
    module: ts.ModuleKind.NodeNext,
    types: [],
  });
  const checker = program.getTypeChecker();
  for (const [name, path] of paths) {
    const file = program.getSourceFile(path);
    const symbol = file && checker.getSymbolAtLocation(file);
    if (!symbol) throw new Error('Missing SDK declarations at ' + path);
    for (const item of checker.getExportsOfModule(symbol)) add('export', name + ' ' + item.name);
  }
}

async function collect() {
  const live = new Set();
  const add = (facet, name) => {
    if (!name || typeof name !== 'string') throw new Error('Invalid ' + facet + ' identifier');
    live.add(facet + ':' + name);
  };
  treeEntries(await toolTree(), add);
  for (const flag of loadGlobalFlags(read('packages/cleo/src/cli/lib/strict-args.ts')))
    add('globalFlag', flag);
  const mcp = await import('../packages/runtime/dist/gateway/mcp/index.js');
  for (const tool of mcp.buildToolsList()) add('stdio', tool.name);
  await sdkEntries(add);
  const hooks = await import('../packages/caamp/dist/hooks.js');
  for (const event of hooks.CANONICAL_HOOK_EVENTS) add('hook', event);
  for (const [provider, profile] of Object.entries(hooks.GENERATED_PROVIDER_HOOK_PROFILES)) {
    for (const [event, mapping] of Object.entries(profile.mappings)) {
      if (mapping.supported) add('mapping', provider + ' ' + event + ' ' + mapping.nativeName);
    }
    for (const event of profile.providerOnlyEvents) add('providerHook', provider + ' ' + event);
  }
  const { default: skills } = await import('../packages/skills/index.js');
  for (const name of skills.listSkills()) {
    if (statSync(skills.getSkillPath(name)).isFile()) add('skill', name);
  }
  const { VERIFICATION_GATE_ORDER } = await import(
    '../packages/core/dist/validation/verification.js'
  );
  for (const gate of VERIFICATION_GATE_ORDER) add('verification', gate);
  for (const file of bundledScripts(read('packages/cleo/src/cli/commands/check.ts'))) {
    if (statSync(resolve(root, file)).isFile()) add('arch', file);
  }
  const { getTableRegistry } = await import('../packages/core/dist/store/table-classification.js');
  const { getTableName, is, Table } = await import('drizzle-orm');
  for (const scope of ['project', 'global']) {
    const registry = getTableRegistry(scope);
    for (const name of Object.keys(registry.tables)) add('registry', scope + ' ' + name);
    for (const { match } of registry.patterns) add('family', scope + ' ' + match);
    const schema = await import('../packages/core/dist/store/schema/cleo-' + scope + '/index.js');
    for (const table of Object.values(schema)) {
      if (is(table, Table)) add('table', scope + ' ' + getTableName(table));
    }
  }
  return live;
}

function unpack(manifest) {
  if (
    manifest?.version !== 1 ||
    !manifest.entries ||
    !manifest.retirements ||
    Array.isArray(manifest.retirements) ||
    typeof manifest.retirements !== 'object'
  ) {
    throw new Error('Invalid capability manifest');
  }
  const ids = new Set();
  for (const [facet, names] of Object.entries(manifest.entries)) {
    if (!/^[a-zA-Z]+$/.test(facet) || !Array.isArray(names) || !names.length) {
      throw new Error('Invalid facet ' + facet);
    }
    for (const name of names) {
      const id = facet + ':' + name;
      if (typeof name !== 'string' || !name.trim() || ids.has(id))
        throw new Error('Invalid entry ' + id);
      ids.add(id);
    }
  }
  if (!ids.size) throw new Error('Empty capability manifest');
  return ids;
}

/**
 * Reject missing registrations and baseline erasure, even on a regenerated branch.
 * @param live - Identities collected from this build.
 * @param manifest - The proposed snapshot and recorded retirements.
 * @param base - The independent Git baseline, if already established.
 * @returns Newly discovered identities awaiting pinning.
 */
export function checkCapabilities(live, manifest, base) {
  const pinned = unpack(manifest);
  const retired = manifest.retirements;
  const errors = [];
  if (base) {
    for (const id of unpack(base)) if (!pinned.has(id)) errors.push('Baseline erased ' + id);
  }
  for (const id of pinned) {
    if (!live.has(id) && !Object.hasOwn(retired, id)) errors.push('Missing ' + id);
  }
  for (const [id, record] of Object.entries(retired)) {
    if (!pinned.has(id) || live.has(id)) errors.push('Unknown or still live ' + id);
    if (
      typeof record?.task !== 'string' ||
      !/^T[1-9]\d*$/.test(record.task) ||
      typeof record.reason !== 'string' ||
      !record.reason.trim()
    ) {
      errors.push('Retirement needs a task and reason for ' + id);
    }
    // Require the current destination even after a second rename.
    if (record?.successor === id || !live.has(record?.successor))
      errors.push('No live successor for ' + id);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return [...live].filter((id) => !pinned.has(id)).sort();
}

/**
 * Group a set of fully qualified IDs into a deterministic versioned snapshot.
 * @param ids - Unique surface:name identifiers.
 * @param retirements - History keyed by the original ID.
 */
export function pack(ids, retirements = {}) {
  const entries = {};
  for (const id of [...ids].sort()) {
    const cut = id.indexOf(':');
    const facet = id.slice(0, cut);
    entries[facet] ??= [];
    entries[facet].push(id.slice(cut + 1));
  }
  return { version: 1, entries, retirements };
}

/** Load the committed baseline. Only a valid commit predating the file returns null. */
export function fromGit(ref) {
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const sha = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  if (!git('ls-tree', sha, '--', snapshot)) return null;
  const prior = JSON.parse(git('show', sha + ':' + snapshot));
  if (!prior) throw new Error('Invalid base snapshot');
  return prior;
}

/** Parse the gate flags without starting a build or accessing a project. */
export function parseManifestArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: 'string' },
      write: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  if (values.base !== undefined && !values.base.trim()) throw new Error('--base needs a ref');
  return values;
}

if (import.meta.main) {
  const values = parseManifestArgs(process.argv.slice(2));
  const base = values.base === undefined ? undefined : fromGit(values.base);
  const live = await collect();
  const file = resolve(root, snapshot);
  const before =
    values.write && !existsSync(file) && !base ? pack(live) : JSON.parse(read(snapshot));
  const additions = checkCapabilities(live, before, base);
  if (values.write) {
    const manifest = pack(new Set([...unpack(before), ...live]), before.retirements);
    // One line per surface keeps the generated snapshot small and searchable by key.
    const lines = Object.entries(manifest.entries).map(
      ([key, names]) => '    ' + JSON.stringify(key) + ': ' + JSON.stringify(names),
    );
    writeFileSync(
      file,
      '{\n  "version": 1,\n  "entries": {\n' +
        lines.join(',\n') +
        '\n  },\n  "retirements": ' +
        JSON.stringify(manifest.retirements, null, 2) +
        '\n}\n',
    );
  } else if (base === null && additions.length) {
    throw new Error('Initial snapshot incomplete. Regenerate with --write');
  }
  const current = pack(live).entries;
  const counts = Object.fromEntries(
    Object.entries(current).map(([key, names]) => [key, names.length]),
  );
  console.log(
    JSON.stringify(
      values.json
        ? { live: current, additions, retirements: before.retirements }
        : {
            total: live.size,
            counts,
            retired: Object.keys(before.retirements).length,
            additions: additions.length,
          },
    ),
  );
  if (additions.length && !values.write)
    console.warn('Run with --write to pin new entries:', additions.slice(0, 10));
}
