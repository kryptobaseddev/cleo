/**
 * Whole-tool-tree builder: one call returns every CLI command and subcommand,
 * every registry operation, the MCP tool name of each exposed operation, and
 * the gaps between those three surfaces.
 *
 * Agents used to learn the surface one "--help" at a time (747 help lookups in
 * a week of transcripts, "cleo review verdict --help" alone 83 times). "cleo
 * ops" listed operation names only, "cleo schema" described one operation per
 * call, and nothing tied a CLI command to its MCP tool. This module is the
 * single projection of all three, used by "cleo ops --tree" and the
 * admin.tool-tree operation (MCP tool cleo_admin_tool_tree).
 *
 * The CLI-to-operation link is static and best-effort: the command manifest
 * generator records the dispatchFromCli('query'|'mutate', domain, op) calls in
 * each command's source block (see generate-command-manifest.mjs).
 *
 * Detail levels keep the default small enough for an agent context:
 *   full   (the default) descriptions, args, tiers, params, examples and CLI-operation links
 *   names  opt-in minimal mode: paths, operation keys and MCP tool names
 *   index  plus one-line descriptions and CLI links (about 150 KB)
 *   full   plus args, usage lines, params and worked examples (about 880 KB;
 *          slice it with domain or command)
 *
 * @task T14857
 * @epic T14706
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArgsDef, CommandDef } from 'citty';
import { OPERATIONS } from '../../dispatch/registry.js';
// T14857: the dispatch table is its own generated module; the startup manifest
// does not carry it, so importing it here adds nothing to any other command.
import { COMMAND_TOOL_INDEX as COMMAND_MANIFEST } from '../generated/command-dispatches.js';

/** Schema identifier carried by every tree. Bump on a breaking shape change. */
export const TOOL_TREE_SCHEMA = 'cleo.tool-tree/v1';

/** How much of each node to return. */
export type ToolTreeDetail = 'names' | 'index' | 'full';

/** One CLI argument or flag (full detail only). */
export interface ToolTreeArg {
  /** Flag or positional name, as typed (no leading dashes). */
  name: string;
  /** 'positional' | 'string' | 'boolean' | 'enum'. */
  type: string;
  required: boolean;
  description?: string;
  alias?: string[];
  default?: unknown;
  /** Allowed values when type is 'enum'. */
  options?: string[];
}

/** One CLI command or subcommand, in a flat list sorted by path. */
export interface ToolTreeCommand {
  /** Full path, e.g. 'review verdict'. */
  path: string;
  /** One-line description (index) or the full description (full). */
  description?: string;
  /** Child command names (one level), so a flat list still shows the hierarchy. */
  subcommands: string[];
  /** 'domain.operation' keys this command dispatches to (static, best effort; top-level only). */
  ops?: string[];
  /** Usage line synthesised from the args (full only). */
  usage?: string;
  /** Arguments and flags (full only). */
  args?: ToolTreeArg[];
}

/** One registry operation. */
export interface ToolTreeOperation {
  /** 'domain.operation'. A query and a mutate operation can share one key; gateway tells them apart. */
  key: string;
  gateway: 'query' | 'mutate';
  tier?: number;
  description?: string;
  /** MCP tool name when the operation is exposed over MCP. */
  mcpTool?: string;
  /** True when the hosted cleo-rpc allowlist also serves it (only set with mcpTool). */
  mcpRemote?: boolean;
  /** True when an owner-signed confirm ticket is required (not served over stdio). */
  mcpApprovalRequired?: boolean;
  /** Top-level CLI commands that dispatch to this operation. */
  cli?: string[];
  /** Full detail only. */
  idempotent?: boolean;
  sessionRequired?: boolean;
  params?: Array<{
    name: string;
    type: string;
    required: boolean;
    description: string;
    enum?: string[];
    cliFlag?: string;
  }>;
  /** Worked example payloads from the operation's input contract (up to 2). */
  examples?: unknown[];
}

/** Surfaces that do not line up. */
export interface ToolTreeGaps {
  /** Top-level CLI commands with no static link to a registry operation. */
  cliWithoutOperation: string[];
  /** Operation keys no CLI command dispatches to (static link). */
  operationsWithoutCli: string[];
  /** Operation counts per domain that are not exposed over MCP. */
  notOnMcpByDomain: Record<string, number>;
  /** Operation counts per domain that ARE exposed over MCP. */
  onMcpByDomain: Record<string, number>;
  /** Registry entries defined more than once ('gateway domain.operation'); the first wins. */
  duplicateOperations: string[];
  /** MCP-exposed operations the hosted cleo-rpc allowlist does not serve. */
  mcpNotRemote: string[];
}

/** The full tree. */
export interface ToolTree {
  schema: typeof TOOL_TREE_SCHEMA;
  cleoVersion: string;
  detail: ToolTreeDetail;
  summary: {
    cliCommands: number;
    cliTopLevel: number;
    operations: number;
    mcpExposed: number;
    mcpRemote: number;
  };
  cli: ToolTreeCommand[];
  operations: ToolTreeOperation[];
  gaps: ToolTreeGaps;
  /** How to dig deeper, in order of cost. */
  next: string[];
}

/** Filters for {@link buildToolTree}. */
export interface ToolTreeOptions {
  /** Keep only operations of this domain (and the CLI commands that dispatch to it). */
  domain?: string;
  /** Select a CLI root with its operation links or a quoted path such as 'memory find' for just that subtree. Nested paths cannot be combined with domain or mcpOnly. */
  command?: string;
  /** Keep only MCP-exposed operations; drops the CLI tree. */
  mcpOnly?: boolean;
  /** Detail level; defaults to 'full' (descriptions, args, tier, params, links). */
  detail?: ToolTreeDetail;
  /** Version string stamped into the tree. */
  cleoVersion?: string;
}

type Resolvable<T> = T | Promise<T> | (() => T | Promise<T>);

/** Version of the running @cleocode/cleo, found by walking up to its package.json. */
function readCleoVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string; version?: string };
        if (parsed.name === '@cleocode/cleo' && parsed.version) return parsed.version;
      } catch {
        // keep walking
      }
    }
    dir = dirname(dir);
  }
  return 'unknown';
}

async function resolveValue<T>(value: Resolvable<T> | undefined): Promise<T | undefined> {
  return typeof value === 'function' ? (value as () => T | Promise<T>)() : value;
}

function asStringList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  return (Array.isArray(value) ? value : [value]).map(String);
}

/** First line of a description, whitespace collapsed, cut at 80 characters. */
export function oneLine(text: string | undefined): string {
  const first = (text ?? '').split('\n')[0] ?? '';
  const flat = first.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? flat.slice(0, 79).trimEnd() + '…' : flat;
}

function describeArgs(schema: ArgsDef | undefined): ToolTreeArg[] {
  const out: ToolTreeArg[] = [];
  for (const [name, def] of Object.entries(schema ?? {})) {
    const d = def as unknown as Record<string, unknown>;
    const arg: ToolTreeArg = {
      name,
      type: typeof d.type === 'string' ? d.type : 'string',
      required: d.required === true,
    };
    if (typeof d.description === 'string') arg.description = d.description;
    const alias = asStringList(d.alias);
    if (alias) arg.alias = alias;
    if (d.default !== undefined) arg.default = d.default;
    const options = asStringList(d.options);
    if (options) arg.options = options;
    out.push(arg);
  }
  return out;
}

function usageLine(path: string, args: ToolTreeArg[], hasSubcommands: boolean): string {
  const parts = ['cleo', path];
  if (hasSubcommands) parts.push('<subcommand>');
  for (const a of args) {
    if (a.type === 'positional') parts.push(a.required ? '<' + a.name + '>' : '[' + a.name + ']');
  }
  for (const a of args) {
    if (a.type === 'positional') continue;
    const flag = '--' + a.name + (a.type === 'boolean' ? '' : ' <value>');
    parts.push(a.required ? flag : '[' + flag + ']');
  }
  return parts.join(' ');
}

/** Walk one command into the flat list (pre-order: a command, then its children by name). */
async function walkCommand(
  def: CommandDef,
  path: string,
  fallbackDescription: string,
  ops: string[],
  detail: ToolTreeDetail,
  out: ToolTreeCommand[],
  depth: number,
): Promise<void> {
  const meta = (await resolveValue(def.meta)) ?? {};
  const schema = await resolveValue(def.args as Resolvable<ArgsDef>);
  const children = await resolveValue(
    def.subCommands as Resolvable<Record<string, Resolvable<CommandDef>>>,
  );
  const childNames = children && depth < 6 ? Object.keys(children).sort() : [];
  const description = meta.description ?? fallbackDescription;
  const node: ToolTreeCommand = { path, subcommands: childNames };
  if (detail !== 'names') {
    // Index keeps descriptions for top-level commands only: 770 subcommand lines would
    // triple the size, and a slice (--command) or --detail full carries them.
    if (detail === 'full') node.description = description;
    else if (depth === 0) node.description = oneLine(description);
    if (ops.length > 0) node.ops = ops;
  }
  if (detail === 'full') {
    const args = describeArgs(schema);
    node.usage = usageLine(path, args, childNames.length > 0);
    node.args = args;
  }
  out.push(node);
  for (const childName of childNames) {
    const child = await resolveValue(children?.[childName]);
    if (child) await walkCommand(child, path + ' ' + childName, '', [], detail, out, depth + 1);
  }
}

/** Edit distance, for the closest-match suggestion. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j] ?? 0;
      row[j] = Math.min(cur + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length] ?? 0;
}

/** Thrown for an unknown --domain or --command filter. Not retryable as given. */
export class ToolTreeFilterError extends Error {
  /** The filter that did not match. */
  readonly field: 'domain' | 'command';
  /** The closest valid value, when one is close enough to suggest. */
  readonly suggestion: string | undefined;
  /** Never retryable unchanged: the same filter fails the same way. */
  readonly retryable = false;
  constructor(
    field: 'domain' | 'command',
    value: string,
    suggestion: string | undefined,
    detail?: string,
  ) {
    super(
      detail ??
        'Unknown ' +
          field +
          " '" +
          value +
          "'" +
          (suggestion ? "; did you mean '" + suggestion + "'?" : ''),
    );
    this.name = 'ToolTreeFilterError';
    this.field = field;
    this.suggestion = suggestion;
  }
}

function unknownFilter(
  field: 'domain' | 'command',
  value: string,
  valid: readonly string[],
): ToolTreeFilterError {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const v of valid) {
    const d = v.startsWith(value) || value.startsWith(v) ? 0 : editDistance(value, v);
    if (d < bestDistance) {
      best = v;
      bestDistance = d;
    }
  }
  const close = best !== undefined && bestDistance <= Math.max(2, Math.floor(value.length / 2));
  return new ToolTreeFilterError(field, value, close ? best : undefined);
}

/**
 * Build the whole tool tree.
 *
 * @param options - Filters, detail level and the version stamp.
 * @returns The deterministic tree: CLI commands sorted by path, operations
 *   sorted by key, so two calls on the same build are byte-identical.
 */
export async function buildToolTree(options: ToolTreeOptions = {}): Promise<ToolTree> {
  const { operationToToolName, CLEO_RPC_REMOTE_OPERATIONS } = await import(
    '@cleocode/runtime/gateway/mcp'
  );
  const detail: ToolTreeDetail = options.detail ?? 'full';
  const remote = new Set<string>(CLEO_RPC_REMOTE_OPERATIONS);

  // CLI-to-operation links come from the generated manifest (top-level only).
  const cliByOp = new Map<string, string[]>();
  for (const entry of COMMAND_MANIFEST) {
    for (const key of entry.dispatches) {
      const list = cliByOp.get(key) ?? [];
      if (!list.includes(entry.name)) list.push(entry.name);
      cliByOp.set(key, list);
    }
  }

  const all = OPERATIONS.map((op) => {
    const key = op.domain + '.' + op.operation;
    const exposed = op.mcpExposed === true;
    const node: ToolTreeOperation = { key, gateway: op.gateway };
    if (detail !== 'names') {
      node.tier = op.tier;
      node.description = detail === 'full' ? op.description : oneLine(op.description);
      const links = (cliByOp.get(key) ?? []).slice().sort();
      if (links.length > 0) node.cli = links;
    }
    if (exposed) {
      node.mcpTool = operationToToolName(op);
      if (detail !== 'names') node.mcpRemote = remote.has(key);
      if (op.mcpApprovalRequired === true) node.mcpApprovalRequired = true;
    }
    if (detail === 'full') {
      node.idempotent = op.idempotent;
      node.sessionRequired = op.sessionRequired;
      node.params = (op.params ?? [])
        .filter((p) => p.hidden !== true)
        .map((p) => ({
          name: p.name,
          type: p.type,
          required: p.required,
          description: p.description,
          ...(p.enum ? { enum: [...p.enum] } : {}),
          ...(p.cli?.flag ? { cliFlag: '--' + p.cli.flag } : {}),
        }));
      node.examples = (op.inputSchema?.examples ?? []).slice(0, 2).map((e) => e.value);
    }
    return { node, op, key, exposed, links: cliByOp.get(key) ?? [] };
  }).sort((a, b) => a.key.localeCompare(b.key) || a.node.gateway.localeCompare(b.node.gateway));

  // The registry holds a duplicate entry for at least one operation (a legacy stub
  // behind the real definition). resolve() takes the first, so the tree does too, and
  // reports the rest under gaps.duplicateOperations instead of listing a key twice.
  const seenIds = new Set<string>();
  const duplicateOperations: string[] = [];
  const unique = all.filter((o) => {
    const id = o.node.gateway + ' ' + o.key;
    if (seenIds.has(id)) {
      if (!duplicateOperations.includes(id)) duplicateOperations.push(id);
      return false;
    }
    seenIds.add(id);
    return true;
  });

  // An unknown --domain or --command is an error with the closest match, not an
  // empty tree an agent would read as "nothing here" (T14857 review).
  if (options.domain) {
    const domains: string[] = [...new Set(unique.map((o): string => o.op.domain))].sort();
    if (!domains.includes(options.domain)) throw unknownFilter('domain', options.domain, domains);
  }
  const [root, ...path] = options.command?.trim().split(/\s+/) ?? [];
  if (root !== undefined) {
    const names = COMMAND_MANIFEST.map((e) => e.name).sort();
    if (!root) {
      throw new ToolTreeFilterError(
        'command',
        root,
        undefined,
        'Supply a command or omit --command.',
      );
    }
    if (!names.includes(root)) throw unknownFilter('command', root, names);
    if (path.length && (options.mcpOnly || options.domain)) {
      throw new ToolTreeFilterError(
        'command',
        root,
        root,
        'Operation filters apply only to top-level commands. Use --command ' +
          root +
          ' or omit --domain and --mcp-only.',
      );
    }
  }

  let kept = unique;
  if (options.domain) kept = kept.filter((o) => o.op.domain === options.domain);
  // Static dispatch links describe a whole root. Do not attribute a sibling's
  // operations to a specific leaf, even when its name resembles an operation key.
  if (root) kept = path.length ? [] : kept.filter((o) => o.links.includes(root));
  if (options.mcpOnly) kept = kept.filter((o) => o.exposed);

  const cli: ToolTreeCommand[] = [];
  if (!options.mcpOnly) {
    const entries = COMMAND_MANIFEST.filter((e) => {
      if (root) return e.name === root;
      if (options.domain) return e.dispatches.some((k) => k.startsWith(options.domain + '.'));
      return true;
    })
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      let def = await entry.load();
      let selected = entry.name;
      for (const segment of path) {
        const children = await resolveValue(
          def.subCommands as Resolvable<Record<string, Resolvable<CommandDef>>>,
        );
        const child =
          children && Object.hasOwn(children, segment)
            ? await resolveValue(children[segment])
            : undefined;
        if (!child) {
          const near = unknownFilter(
            'command',
            segment,
            Object.keys(children ?? {}).sort(),
          ).suggestion;
          const suggestion = near ? selected + ' ' + near : selected;
          // The gateway uses suggestion as one unquoted shell argument.
          throw new ToolTreeFilterError(
            'command',
            segment,
            entry.name,
            "Unknown command '" + selected + ' ' + segment + "'. Try '" + suggestion + "'.",
          );
        }
        def = child;
        selected += ' ' + segment;
      }
      await walkCommand(
        def,
        selected,
        path.length ? '' : entry.description,
        path.length ? [] : [...entry.dispatches].sort(),
        detail,
        cli,
        path.length,
      );
    }
  }

  const byDomain = (rows: typeof unique): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.op.domain] = (counts[r.op.domain] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };
  const gaps: ToolTreeGaps = {
    cliWithoutOperation: COMMAND_MANIFEST.filter((e) => e.dispatches.length === 0)
      .map((e) => e.name)
      .sort(),
    operationsWithoutCli: unique.filter((o) => o.links.length === 0).map((o) => o.key),
    notOnMcpByDomain: byDomain(unique.filter((o) => !o.exposed)),
    onMcpByDomain: byDomain(unique.filter((o) => o.exposed)),
    duplicateOperations,
    mcpNotRemote: unique.filter((o) => o.exposed && !remote.has(o.key)).map((o) => o.key),
  };

  return {
    schema: TOOL_TREE_SCHEMA,
    cleoVersion: options.cleoVersion ?? readCleoVersion(),
    detail,
    summary: {
      cliCommands: cli.length,
      cliTopLevel: COMMAND_MANIFEST.length,
      operations: kept.length,
      mcpExposed: kept.filter((o) => o.exposed).length,
      mcpRemote: kept.filter((o) => o.exposed && remote.has(o.key)).length,
    },
    cli,
    operations: kept.map((o) => o.node),
    gaps,
    next: [
      ...(path.length
        ? [
            'cleo ops --tree --command ' +
              root +
              ' --detail index   operation links are available at the root only',
          ]
        : []),
      'cleo schema <domain.operation> --include-examples   full parameter schema for one operation',
      'cleo <command> --help                               human help for one command',
      'cleo ops --tree --detail index                      one-line descriptions for every command and operation',
      'cleo ops --tree --detail full --command <name>      every arg of one command and its operations',
      'cleo ops --tree --domain <domain> | --mcp-only      a slice of this tree',
    ],
  };
}
