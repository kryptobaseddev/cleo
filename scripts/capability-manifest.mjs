/**
 * T15399 · Protect the identities an agent can discover after an upgrade.
 * Build first. Run node scripts/capability-manifest.mjs [--base <ref>] [--target <ref>] [--write].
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

const gitExec = (repoRoot, ...args) =>
  execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const tryGit = (repoRoot, ...args) => {
  try {
    return gitExec(repoRoot, ...args).trim() || null;
  } catch {
    return null;
  }
};

function readSnapshotAtSha(sha, repoRoot) {
  if (!gitExec(repoRoot, 'ls-tree', sha, '--', snapshot).trim()) return null;
  const prior = JSON.parse(gitExec(repoRoot, 'show', sha + ':' + snapshot));
  if (!prior) throw new Error('Invalid base snapshot');
  return prior;
}

function formatCommit(ref, sha) {
  const short = sha.slice(0, 7);
  if (!ref || ref === sha || sha.startsWith(ref)) return short;
  return `${ref} (${short})`;
}

/**
 * Load the committed baseline from a Git ref.
 * Only a valid commit predating the file returns null; an invalid ref throws.
 * @param {string} ref - Git ref or commit SHA.
 * @param {string} [repoRoot] - Repository root directory.
 */
export function fromGit(ref, repoRoot = root) {
  const sha = gitExec(
    repoRoot,
    'rev-parse',
    '--verify',
    '--end-of-options',
    ref + '^{commit}',
  ).trim();
  return readSnapshotAtSha(sha, repoRoot);
}

function findTargetFallback({ repoRoot, headRef, targetCandidates, excludeSha }) {
  const resolvedTargets = [];
  for (const candidate of targetCandidates) {
    const sha = tryGit(
      repoRoot,
      'rev-parse',
      '--verify',
      '--end-of-options',
      candidate + '^{commit}',
    );
    if (sha) resolvedTargets.push({ ref: candidate, sha });
  }

  for (const target of resolvedTargets) {
    const mbSha = tryGit(repoRoot, 'merge-base', headRef, target.sha);
    if (mbSha && mbSha !== excludeSha) {
      const manifest = readSnapshotAtSha(mbSha, repoRoot);
      if (manifest !== null) {
        return {
          manifest,
          source: 'merge-base',
          ref: target.ref,
          sha: mbSha,
          label: `merge-base ${mbSha.slice(0, 7)} (${target.ref}):${snapshot}`,
        };
      }
    }
  }

  for (const target of resolvedTargets) {
    if (target.sha === excludeSha) continue;
    const manifest = readSnapshotAtSha(target.sha, repoRoot);
    if (manifest !== null) {
      return {
        manifest,
        source: 'target',
        ref: target.ref,
        sha: target.sha,
        label: `target manifest ${formatCommit(target.ref, target.sha)}:${snapshot}`,
      };
    }
  }

  return null;
}

/**
 * Resolve which capability manifest to compare against.
 * Uses the requested base manifest when present; when the base predates the
 * manifest, falls back to the merge-base manifest, then the target branch's
 * current manifest, then the workspace manifest, never failing on an absent file.
 * @param {{
 *   baseRef?: string,
 *   targetRef?: string,
 *   repoRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   headRef?: string,
 * }} [options]
 */
export function resolveBaseline({
  baseRef,
  targetRef,
  repoRoot = root,
  env = process.env,
  headRef = 'HEAD',
} = {}) {
  const targetCandidates = [];
  if (targetRef) {
    targetCandidates.push(targetRef);
  } else {
    const ghBase = env.GITHUB_BASE_REF?.trim();
    if (ghBase) targetCandidates.push(`origin/${ghBase}`, ghBase);
    targetCandidates.push('origin/main', 'main');
  }
  const uniqueTargets = [...new Set(targetCandidates)];

  if (baseRef !== undefined) {
    const baseSha = gitExec(
      repoRoot,
      'rev-parse',
      '--verify',
      '--end-of-options',
      baseRef + '^{commit}',
    ).trim();
    const baseManifest = readSnapshotAtSha(baseSha, repoRoot);
    if (baseManifest !== null) {
      const label = `${formatCommit(baseRef, baseSha)}:${snapshot}`;
      return {
        manifest: baseManifest,
        source: 'base',
        ref: baseRef,
        sha: baseSha,
        label,
        message: `Compared against base manifest ${label}`,
      };
    }

    const baseLabel = formatCommit(baseRef, baseSha);
    const headBaseMb = tryGit(repoRoot, 'merge-base', headRef, baseSha);
    if (headBaseMb && headBaseMb !== baseSha) {
      const mbManifest = readSnapshotAtSha(headBaseMb, repoRoot);
      if (mbManifest !== null) {
        const label = `merge-base ${headBaseMb.slice(0, 7)} (${baseRef}):${snapshot}`;
        return {
          manifest: mbManifest,
          source: 'merge-base',
          ref: baseRef,
          sha: headBaseMb,
          baseRef,
          baseSha,
          label,
          message: `No base manifest at ${baseLabel}; compared against ${label}`,
        };
      }
    }

    const fallback = findTargetFallback({
      repoRoot,
      headRef,
      targetCandidates: uniqueTargets,
      excludeSha: baseSha,
    });
    if (fallback) {
      return {
        ...fallback,
        baseRef,
        baseSha,
        message: `No base manifest at ${baseLabel}; compared against ${fallback.label}`,
      };
    }

    if (existsSync(resolve(repoRoot, snapshot))) {
      const label = `workspace ${snapshot}`;
      return {
        manifest: null,
        source: 'workspace',
        ref: null,
        sha: null,
        baseRef,
        baseSha,
        label,
        message: `No base manifest at ${baseLabel}; compared against ${label}`,
      };
    }

    return {
      manifest: null,
      source: 'none',
      ref: null,
      sha: null,
      baseRef,
      baseSha,
      label: 'none',
      message: `No base manifest at ${baseLabel}; no manifest present in merge-base, target, or workspace`,
    };
  }

  if (existsSync(resolve(repoRoot, snapshot))) {
    const label = `workspace ${snapshot}`;
    return {
      manifest: undefined,
      source: 'workspace',
      ref: null,
      sha: null,
      label,
      message: `Compared against ${label}`,
    };
  }

  const fallback = findTargetFallback({ repoRoot, headRef, targetCandidates: uniqueTargets });
  if (fallback) {
    return {
      ...fallback,
      message: `No workspace manifest at ${snapshot}; compared against ${fallback.label}`,
    };
  }

  return {
    manifest: null,
    source: 'none',
    ref: null,
    sha: null,
    label: 'none',
    message: `No manifest present at ${snapshot} or target branch`,
  };
}

/**
 * Evaluate live capabilities against the resolved baseline and workspace snapshot.
 * Never fails when the baseline manifest file is absent; still fails on real retirements.
 * @param {{
 *   live: Set<string>,
 *   baseRef?: string,
 *   targetRef?: string,
 *   write?: boolean,
 *   repoRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   headRef?: string,
 * }} options
 */
export function evaluateCapabilities({
  live,
  baseRef,
  targetRef,
  write = false,
  repoRoot = root,
  env = process.env,
  headRef = 'HEAD',
}) {
  const baseline = resolveBaseline({ baseRef, targetRef, repoRoot, env, headRef });
  const file = resolve(repoRoot, snapshot);
  const hasWorkspace = existsSync(file);

  if (!hasWorkspace && !baseline.manifest && !write) {
    return {
      baseline,
      before: null,
      additions: [...live].sort(),
      retired: 0,
    };
  }

  const before = hasWorkspace
    ? JSON.parse(readFileSync(file, 'utf8'))
    : (baseline.manifest ?? pack(live));

  let additions;
  try {
    additions = checkCapabilities(live, before, baseline.manifest ?? undefined);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Capability retirement check failed (${baseline.message}):\n${detail}`, {
      cause: err,
    });
  }

  return {
    baseline,
    before,
    additions,
    retired: Object.keys(before.retirements).length,
  };
}

/** Parse the gate flags without starting a build or accessing a project. */
export function parseManifestArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: 'string' },
      target: { type: 'string' },
      write: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  if (values.base !== undefined && !values.base.trim()) throw new Error('--base needs a ref');
  if (values.target !== undefined && !values.target.trim()) throw new Error('--target needs a ref');
  return values;
}

if (import.meta.main) {
  const values = parseManifestArgs(process.argv.slice(2));
  const live = await collect();
  const { baseline, before, additions, retired } = evaluateCapabilities({
    live,
    baseRef: values.base,
    targetRef: values.target,
    write: Boolean(values.write),
  });
  if (values.write) {
    const file = resolve(root, snapshot);
    const seed = before ?? pack(live);
    const manifest = pack(new Set([...unpack(seed), ...live]), seed.retirements);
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
  }
  const current = pack(live).entries;
  const counts = Object.fromEntries(
    Object.entries(current).map(([key, names]) => [key, names.length]),
  );
  console.error(baseline.message);
  console.log(
    JSON.stringify(
      values.json
        ? {
            comparedAgainst: baseline.label,
            message: baseline.message,
            live: current,
            additions,
            retirements: before?.retirements ?? {},
          }
        : {
            comparedAgainst: baseline.label,
            message: baseline.message,
            total: live.size,
            counts,
            retired,
            additions: additions.length,
          },
    ),
  );
  if (additions.length && !values.write)
    console.warn('Run with --write to pin new entries:', additions.slice(0, 10));
}
