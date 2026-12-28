/**
 * Whole tool tree: one call returns every CLI command, operation and MCP tool
 * name, and the gaps between them (T14857).
 *
 * The completeness tests are the point: they fail when a command, an operation
 * or an MCP tool is added without showing up in the tree, so the tree cannot
 * drift behind the surfaces it describes.
 *
 * @task T14857
 * @epic T14706
 */

import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '../../dispatch/registry.js';
import { COMMAND_TOOL_INDEX as COMMAND_MANIFEST } from '../generated/command-dispatches.js';
import { buildToolTree, oneLine, TOOL_TREE_SCHEMA, ToolTreeFilterError } from '../lib/tool-tree.js';

describe('buildToolTree', () => {
  it('stamps the schema and a version, and is byte-identical on a second call', async () => {
    const a = await buildToolTree();
    const b = await buildToolTree();
    expect(a.schema).toBe(TOOL_TREE_SCHEMA);
    expect(a.cleoVersion).toMatch(/^\d{4}\.\d+\.\d+/);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('lists every top-level CLI command in the manifest, with subcommand paths', async () => {
    const tree = await buildToolTree();
    const paths = new Set(tree.cli.map((c) => c.path));
    for (const entry of COMMAND_MANIFEST) expect(paths.has(entry.name)).toBe(true);
    expect(tree.summary.cliTopLevel).toBe(COMMAND_MANIFEST.length);
    expect(tree.summary.cliCommands).toBe(tree.cli.length);
    // A nested subcommand is reachable by its full path, and its parent names it.
    expect(paths.has('review verdict')).toBe(true);
    expect(tree.cli.find((c) => c.path === 'review')?.subcommands).toContain('verdict');
    // The list is sorted so a diff of two trees shows only real changes.
    expect(tree.cli.slice(0, 40).map((c) => c.path)).toEqual(
      [...tree.cli.slice(0, 40).map((c) => c.path)].sort((x, y) => x.localeCompare(y)),
    );
  });

  it('covers inline version and root aliases including descendant paths, usage and operation links', async () => {
    const tree = await buildToolTree();
    const paths = new Set(tree.cli.map((c) => c.path));
    expect(paths.size).toBe(tree.cli.length);
    expect((await buildToolTree({ command: 'version' })).cli).toEqual([
      expect.objectContaining({ path: 'version', usage: 'cleo version', args: [] }),
    ]);
    for (const [alias, primary] of Object.entries({
      ls: 'list',
      rm: 'delete',
      tags: 'labels',
      pipeline: 'phase',
    })) {
      const actual = await buildToolTree({ command: alias });
      const canonical = await buildToolTree({ command: primary });
      expect(actual.cli).toEqual(
        canonical.cli.map((node) => ({
          ...node,
          path: alias + node.path.slice(primary.length),
          usage: node.usage?.replace('cleo ' + primary, 'cleo ' + alias),
        })),
      );
      expect(actual.operations).toEqual(canonical.operations);
      for (const node of actual.cli) expect(paths.has(node.path)).toBe(true);
    }
  });

  it('lists every registry operation exactly once', async () => {
    const tree = await buildToolTree();
    // A query and a mutate operation can share one domain.operation key, so
    // the gateway is part of the identity.
    const ids = tree.operations.map((o) => o.gateway + ' ' + o.key);
    expect(new Set(ids).size).toBe(ids.length);
    const registryIds = OPERATIONS.map((o) => o.gateway + ' ' + o.domain + '.' + o.operation);
    expect(ids.sort()).toEqual([...new Set(registryIds)].sort());
    // A registry entry defined twice is listed once and reported, never silently dropped.
    const duplicates = registryIds.filter((id, i) => registryIds.indexOf(id) !== i);
    expect(tree.gaps.duplicateOperations.sort()).toEqual([...new Set(duplicates)].sort());
    expect(tree.summary.operations).toBe(new Set(registryIds).size);
  });

  it('carries the MCP tool name of every exposed operation, and only those', async () => {
    const { buildToolsList, operationToToolName, exposedOperations } = await import(
      '@cleocode/runtime/gateway/mcp'
    );
    const tree = await buildToolTree();
    const treeTools = tree.operations.flatMap((o) => (o.mcpTool ? [o.mcpTool] : []));
    for (const tool of buildToolsList()) expect(treeTools).toContain(tool.name);
    for (const op of exposedOperations()) {
      const row = tree.operations.find(
        (o) => o.key === op.domain + '.' + op.operation && o.gateway === op.gateway,
      );
      expect(row?.mcpTool).toBe(operationToToolName(op));
    }
    for (const row of tree.operations) {
      const def = OPERATIONS.find(
        (o) => o.domain + '.' + o.operation === row.key && o.gateway === row.gateway,
      );
      expect(row.mcpTool !== undefined).toBe(def?.mcpExposed === true);
    }
    expect(tree.summary.mcpExposed).toBe(treeTools.length);
  });

  it('exposes itself: admin.tool-tree has an MCP tool, is remote-served, and ops dispatches to it', async () => {
    const tree = await buildToolTree({ detail: 'index' });
    const self = tree.operations.find((o) => o.key === 'admin.tool-tree');
    expect(self?.mcpTool).toBe('cleo_admin_tool_tree');
    expect(self?.mcpRemote).toBe(true);
    expect(self?.cli).toContain('ops');
  });

  it('links CLI commands to the operations they dispatch to', async () => {
    const tree = await buildToolTree({ detail: 'index' });
    expect(tree.cli.find((c) => c.path === 'add')?.ops).toContain('tasks.add');
    expect(tree.operations.find((o) => o.key === 'tasks.add')?.cli).toContain('add');
  });

  it('reports the gaps between the surfaces', async () => {
    const tree = await buildToolTree();
    const { gaps } = tree;
    expect(gaps.onMcpByDomain.tasks).toBeGreaterThan(0);
    // Real gaps today: session, docs and memory operations are not on MCP.
    expect(gaps.notOnMcpByDomain.session).toBeGreaterThan(0);
    expect(gaps.notOnMcpByDomain.tasks ?? 0).toBeLessThan(
      OPERATIONS.filter((o) => o.domain === 'tasks').length,
    );
    expect(gaps.cliWithoutOperation.length).toBe(
      COMMAND_MANIFEST.filter((e) => e.dispatches.length === 0).length,
    );
    expect(gaps.operationsWithoutCli).toEqual(
      expect.arrayContaining(
        tree.operations
          .filter((o) => !o.cli)
          .map((o) => o.key)
          .slice(0, 1),
      ),
    );
  });

  it('filters by domain, command and mcpOnly', async () => {
    const byDomain = await buildToolTree({ domain: 'tasks', detail: 'index' });
    expect(byDomain.operations.length).toBeGreaterThan(5);
    expect(byDomain.operations.every((o) => o.key.startsWith('tasks.'))).toBe(true);
    expect(byDomain.cli.some((c) => c.path === 'add')).toBe(true);

    const byCommand = await buildToolTree({ command: 'add', detail: 'index' });
    expect(byCommand.cli.every((c) => c.path === 'add' || c.path.startsWith('add '))).toBe(true);
    expect(byCommand.operations.map((o) => o.key)).toContain('tasks.add');

    const mcp = await buildToolTree({ mcpOnly: true });
    expect(mcp.cli).toEqual([]);
    expect(mcp.operations.length).toBeGreaterThan(0);
    expect(mcp.operations.every((o) => o.mcpTool !== undefined)).toBe(true);
  });

  it('defaults to full detail and keeps names as an opt-in minimal mode', async () => {
    const def = await buildToolTree({ command: 'review' });
    const names = await buildToolTree({ detail: 'names' });
    const index = await buildToolTree({ detail: 'index' });
    expect(def.detail).toBe('full');
    expect(names.detail).toBe('names');
    expect(names.cli[0]?.description).toBeUndefined();
    expect(names.operations[0]?.description).toBeUndefined();
    expect(JSON.stringify(names).length).toBeLessThan(JSON.stringify(index).length);
    // index: top-level commands carry a one-line description, capped.
    const top = index.cli.find((c) => c.path === 'add');
    expect(top?.description).toBeTruthy();
    expect(top?.description?.length).toBeLessThanOrEqual(80);
    expect(index.cli.find((c) => c.path === 'review verdict')?.description).toBeUndefined();
    // default (full): args and a usage line, with required flags marked.
    const verdict = def.cli.find((c) => c.path === 'review verdict');
    expect(verdict?.usage).toMatch(/^cleo review verdict/);
    expect(verdict?.args?.some((a) => a.name === 'task')).toBe(true);
  });

  it('the default tree carries descriptions, args, tiers, params and op links (AC1 coverage)', async () => {
    const tree = await buildToolTree();
    const ops = tree.operations;
    const withDesc = ops.filter((o) => (o.description ?? '').length > 0).length;
    const withTier = ops.filter((o) => typeof o.tier === 'number').length;
    const withParams = ops.filter((o) => (o.params?.length ?? 0) > 0).length;
    const withLinks = ops.filter((o) => (o.cli?.length ?? 0) > 0).length;
    const cmdDesc = tree.cli.filter((c) => (c.description ?? '').length > 0).length;
    const cmdArgs = tree.cli.filter((c) => (c.args?.length ?? 0) > 0).length;
    for (const n of [withDesc, withTier, withParams, withLinks, cmdDesc, cmdArgs]) {
      expect(n).toBeGreaterThan(0);
    }
    // Every operation has a tier and a description; the registry requires both.
    expect(withTier).toBe(ops.length);
    expect(withDesc).toBe(ops.length);
  });

  it('advertises usable CLI flags for operation parameters', async () => {
    const tree = await buildToolTree({ detail: 'full' });
    for (const op of tree.operations) {
      for (const param of op.params ?? []) {
        if (param.cliFlag !== undefined) {
          expect(param.cliFlag, `${op.key}.${param.name}`).toMatch(/^--[a-z][a-z0-9-]*$/);
        }
      }
    }
    const args = tree.cli.find((c) => c.path === 'memory find')?.args;
    const params = tree.operations.find((op) => op.key === 'memory.find')?.params;
    const flags = { agent: 'agent', includePartial: 'include-partial' };
    for (const [name, flag] of Object.entries(flags)) {
      expect(args?.some((arg) => arg.name === flag)).toBe(true);
      expect(params?.find((p) => p.name === name)?.cliFlag).toBe(`--${flag}`);
    }
  });

  it('credits docs.* dispatches to the docs command, not the first command in docs.ts (AC2)', async () => {
    const docs = COMMAND_MANIFEST.find((e) => e.name === 'docs');
    expect(docs?.dispatches).toEqual(
      expect.arrayContaining(['docs.add', 'docs.fetch', 'docs.list']),
    );
    const llm = COMMAND_MANIFEST.find((e) => e.name === 'llm-output');
    expect(llm?.dispatches.some((k) => k === 'docs.add' || k === 'docs.list')).toBe(false);
    const tree = await buildToolTree({ detail: 'names' });
    expect(tree.gaps.cliWithoutOperation).not.toContain('docs');
    const add = (await buildToolTree({ domain: 'docs' })).operations.find(
      (o) => o.key === 'docs.add',
    );
    expect(add?.cli).toContain('docs');
  });

  it('every operation a CLI command file dispatches to by literal name has a CLI link (T14857 review)', async () => {
    // docs.ts passes the operation through the dispatchDocsRaw wrapper (a variable), which the
    // generator once could not see: five docs.* operations had no link. Scan every command file for
    // literal dispatches (direct and through a wrapper) and require a link for each.
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(__dirname, '..', 'commands');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts') && !full.includes('__tests__')) files.push(full);
      }
    };
    walk(root);
    const direct =
      /dispatch(?:FromCli|Raw)\(\s*['"](?:query|mutate)['"]\s*,\s*['"]([a-z]+)['"]\s*,\s*['"]([A-Za-z0-9._-]+)['"]/g;
    const viaDocsWrapper =
      /dispatchDocsRaw\(\s*['"](?:query|mutate)['"]\s*,\s*['"]([A-Za-z0-9._-]+)['"]/g;
    const wanted = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(direct)) wanted.add(m[1] + '.' + m[2]);
      for (const m of text.matchAll(viaDocsWrapper)) wanted.add('docs.' + m[1]);
    }
    expect(wanted.size).toBeGreaterThan(50);
    const tree = await buildToolTree();
    const byKey = new Map(tree.operations.map((o) => [o.key, o]));
    const unlinked = [...wanted]
      .filter((k) => byKey.has(k) && (byKey.get(k)?.cli?.length ?? 0) === 0)
      .sort();
    expect(unlinked).toEqual([]);
    for (const k of ['docs.find', 'docs.rank', 'docs.search', 'docs.versions', 'docs.status']) {
      expect(byKey.get(k)?.cli).toContain('docs');
    }
  });

  it('rejects an unknown --domain or --command with retryable:false and the closest match', async () => {
    await expect(buildToolTree({ domain: 'taks' })).rejects.toMatchObject({
      name: 'ToolTreeFilterError',
      field: 'domain',
      suggestion: 'tasks',
      retryable: false,
    });
    await expect(buildToolTree({ command: 'reviw' })).rejects.toMatchObject({
      field: 'command',
      suggestion: 'review',
      retryable: false,
    });
    const err = await buildToolTree({ command: 'zzzzzzzzzzzz' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolTreeFilterError);
    expect((err as ToolTreeFilterError).suggestion).toBeUndefined();
  });

  it('full detail carries params and worked examples for an operation', async () => {
    const tree = await buildToolTree({ detail: 'full', domain: 'tasks' });
    const add = tree.operations.find((o) => o.key === 'tasks.add');
    expect(add?.params?.some((p) => p.name === 'title' && p.required)).toBe(true);
    expect(Array.isArray(add?.examples)).toBe(true);
  });
});

describe('oneLine', () => {
  it('takes the first line, collapses whitespace and caps at 80 characters', () => {
    expect(oneLine('First   line\nsecond line')).toBe('First line');
    const long = oneLine('x'.repeat(200));
    expect(long.length).toBe(80);
    expect(long.endsWith('…')).toBe(true);
    expect(oneLine(undefined)).toBe('');
  });
});
