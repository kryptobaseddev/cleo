/**
 * T16410: a command called without an argument it needs must fail. `add`,
 * `update`, `verify`, `import` and `schema` printed their help and exited 0,
 * which a script or an agent takes for success.
 *
 * The line: a command GROUP called bare (`cleo docs`) may print its help and
 * exit 0, because it names nothing to do. A command that does something may not.
 *
 * Not covered:
 * - an argument needed only in some modes when it is a named flag, or stands
 *   beside a required one (`ask answer`, `claim show`): only the source search
 *   for a printed help looks at those;
 * - a named flag that is always needed but not declared `required: true`: citty
 *   does not know it, so only its handler can refuse;
 * - the commands marked BELOW: dispatch or core refuses them, and their handlers
 *   are not called here;
 * - a description that wrongly says the argument may be left out is believed.
 *
 * @task T16410
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { ArgsDef, CommandDef } from 'citty';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatchFromCli, dispatchRaw } from '../../dispatch/adapters/cli.js';
import { COMMAND_MANIFEST } from '../generated/command-manifest.js';
import { lazyCommand } from '../lazy-command.js';
import { defineCommand, runCommand, showUsage } from '../lib/define-cli-command.js';
import { usageLine } from '../resolve-subcommand.js';
import { assertSpawnReachedCommand, parseSoleEnvelope } from './helpers/envelope.js';

vi.mock('../../dispatch/adapters/cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../dispatch/adapters/cli.js')>()),
  dispatchFromCli: vi.fn(),
  dispatchRaw: vi.fn(),
}));

/** Commands that may answer a bare call with their help, each with the reason. */
const HELP_ON_BARE_CALL: Readonly<Record<string, string>> = {
  safestop: 'ends the session, so a bare call shows the help and ends nothing (T16408)',
};

/** The commands that had a guard of their own, and the argument each needs. */
const GUARDED: ReadonlyArray<readonly [command: string, argument: string]> = [
  ['add', 'title'],
  ['update', 'taskId'],
  ['verify', 'taskId'],
  ['import', 'file'],
  ['schema', 'operation'],
];

/** Commands whose own handler refuses a bare call; each is called below. */
const REFUSED_BY_HANDLER: readonly string[] = [
  ...GUARDED.map(([command]) => command),
  'backup recover',
  'docs audit',
  'docs query',
  'reason impact',
  'recover',
  'unclaim',
  'worktree destroy',
];

const BELOW = 'refused below the handler, by dispatch or core';
const LOGIN = 'asks on a terminal, otherwise picks the target or fails';

/** Commands with an optional positional whose description does not say what leaving it out does. */
const MAY_BE_LEFT_OUT: Readonly<Record<string, string>> = {
  'auth login': LOGIN,
  'cloud conflicts': 'lists the conflicts; only resolve needs the id',
  'cloud lease': 'release is its only action',
  'cloud restore': 'restores the current project',
  'docs citations': BELOW,
  'docs modernize': BELOW,
  find: BELOW,
  grade: 'lists past grades',
  init: 'the name is optional',
  'lean level': 'shows the level',
  'llm login': LOGIN,
  login: LOGIN,
  'memory decision-find': BELOW,
  'orchestrate ivtr': 'a removed command that prints its notice',
  'tasks find': BELOW,
};

interface Node {
  readonly path: string;
  readonly command: CommandDef;
  readonly args: ArgsDef;
  readonly isGroup: boolean;
}

async function resolved<T>(value: unknown): Promise<T> {
  return (await (typeof value === 'function' ? value() : value)) as T;
}

/** `command` and every command below it. */
async function nodesOf(path: string, command: CommandDef): Promise<Node[]> {
  const children = Object.entries(
    (await resolved<Record<string, unknown> | undefined>(command.subCommands)) ?? {},
  );
  const args = (await resolved<ArgsDef | undefined>(command.args)) ?? {};
  const nested = await Promise.all(
    children.map(async ([name, child]) =>
      nodesOf(`${path} ${name}`, await resolved<CommandDef>(child)),
    ),
  );
  return [{ path, command, args, isGroup: children.length > 0 }, ...nested.flat()];
}

/** Does the command's own handler print the help? Only a group has a reason to. */
function printsHelp(command: CommandDef): boolean {
  return /\b(?:showUsage|renderUsage)\b/.test(String(command.run ?? ''));
}

/** The arguments citty itself refuses a call without. */
function requiredArguments(args: ArgsDef): string[] {
  return Object.entries(args).flatMap(([name, def]) => {
    const required = def.type === 'positional' ? def.required !== false : def.required === true;
    return required && def.default === undefined ? [name] : [];
  });
}

/** Has the command an optional positional whose description is silent on leaving it out? */
function hasUnexplainedPositional(args: ArgsDef): boolean {
  return Object.values(args).some(
    (def) =>
      def.type === 'positional' &&
      def.required === false &&
      def.default === undefined &&
      !/\b(?:omit|optional|defaults?)\b/i.test(def.description ?? ''),
  );
}

/** The manifest as the CLI mounts it. */
const root: CommandDef = {
  meta: { name: 'cleo' },
  subCommands: Object.fromEntries(
    COMMAND_MANIFEST.map((entry) => [
      entry.name,
      lazyCommand({ name: entry.name, description: entry.description }, entry.load),
    ]),
  ),
};

describe('every command in the manifest (T16410)', () => {
  const nodes: Node[] = [];

  beforeAll(async () => {
    for (const entry of COMMAND_MANIFEST) {
      nodes.push(...(await nodesOf(entry.name, await entry.load())));
    }
  }, 180_000);

  it('a needed positional is declared required, refused by the handler, or a known exception', () => {
    const undeclared = nodes
      .filter((node) => requiredArguments(node.args).length === 0)
      .filter((node) => hasUnexplainedPositional(node.args))
      .map((node) => node.path)
      .filter((path) => !REFUSED_BY_HANDLER.includes(path));
    expect(
      undeclared.sort(),
      'declare it `required: true`; or use assertArgument and list it in REFUSED_BY_HANDLER; or say in its description what leaving it out does',
    ).toEqual(Object.keys(MAY_BE_LEFT_OUT).sort());
  });

  it('no command that does something prints its help from its handler', () => {
    const found = nodes
      .filter((node) => !node.isGroup && printsHelp(node.command))
      .map((node) => node.path);
    expect(found.sort()).toEqual(Object.keys(HELP_ON_BARE_CALL).sort());
  });

  it('the check above sees a handler that prints its help', () => {
    const guarded = defineCommand({
      args: { file: { type: 'positional', required: false } },
      async run({ args, cmd }) {
        if (!args.file) await showUsage(cmd);
      },
    });
    expect(printsHelp(guarded as CommandDef)).toBe(true);
  });

  it('a declared argument is refused through our wrapper, and our usage names it', async () => {
    const declared = nodes.filter((node) => requiredArguments(node.args).length > 0);
    expect(declared.length).toBeGreaterThan(0);
    for (const node of declared) {
      const rawArgs = node.path.split(' ');
      const error: unknown = await runCommand(root, { rawArgs }).catch((e: unknown) => e);
      expect(error, node.path).toMatchObject({ name: 'CLIError', code: 'EARG' });
      const usage = await usageLine(root, rawArgs, (error as Error).message);
      expect(usage).toContain(`Usage: cleo ${node.path} `);
      for (const name of requiredArguments(node.args)) {
        expect(usage, node.path).toMatch(new RegExp(`(?:<${name}>|--${name} )`));
      }
    }
  });
});

/** Thrown in place of ending the test process. */
class Exit extends Error {
  readonly code: number;

  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** The exit code of a call with no arguments, and what it printed. */
async function bareCall(path: string): Promise<{ exit: number; printed: string }> {
  let printed = '';
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    printed += parts.join(' ');
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Exit(Number(code ?? 0));
  });
  try {
    await runCommand(root, { rawArgs: path.split(' ') });
    return { exit: Number(process.exitCode ?? 0), printed };
  } catch (error) {
    if (error instanceof Exit) return { exit: error.code, printed };
    // The CLI runner answers citty's argument error with exit 1.
    if (error instanceof Error && error.name === 'CLIError') return { exit: 1, printed };
    throw error;
  }
}

/** The databases in this test fork's own CLEO home; the test setup refuses any other place. */
function databases(): string[] {
  return readdirSync(process.env['CLEO_HOME'] ?? '', { recursive: true, encoding: 'utf-8' })
    .filter((name) => name.endsWith('.db'))
    .sort();
}

describe('the commands whose own handler refuses a bare call (T16410)', () => {
  const exitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it.each(REFUSED_BY_HANDLER)('%s fails before any dispatch or store', async (path) => {
    vi.mocked(dispatchFromCli).mockClear();
    vi.mocked(dispatchRaw).mockClear();
    process.exitCode = undefined;
    const before = databases();
    const { exit, printed } = await bareCall(path);
    expect(exit).toBeGreaterThan(0);
    expect(printed).not.toContain('USAGE');
    expect(dispatchFromCli).not.toHaveBeenCalled();
    expect(dispatchRaw).not.toHaveBeenCalled();
    expect(databases()).toEqual(before);
  });
});

describe('the commands that had a guard of their own (T16410)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(GUARDED)('%s without its argument fails and prints no help', async (name, argument) => {
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    const message = `Missing required positional argument: ${argument.toUpperCase()}`;
    await expect(runCommand(root, { rawArgs: [name] })).rejects.toMatchObject({
      name: 'CLIError',
      code: 'EARG',
      message,
    });
    expect(print).not.toHaveBeenCalled();
    expect(await usageLine(root, [name], message)).toBe(
      `Usage: cleo ${name} <${argument}> [options]`,
    );
  });
});

const CLI_DIST = resolve(import.meta.dirname, '..', '..', '..', 'dist', 'cli', 'index.js');

/** Run the built CLI outside any project. */
function runCli(args: string[]): { stdout: string; status: number | null } {
  const { stdout, status } = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd: tmpdir(),
    encoding: 'utf-8',
    timeout: 30_000,
  });
  return { stdout, status };
}

describe.skipIf(!existsSync(CLI_DIST))('the built CLI (T16410)', () => {
  it.each(GUARDED)('%s: one error envelope and exit 1; --help exits 0', (name, argument) => {
    const bare = runCli([name]);
    expect(bare.status).toBe(1);
    assertSpawnReachedCommand(bare.stdout);
    expect(parseSoleEnvelope(bare.stdout)).toMatchObject({
      success: false,
      error: {
        codeName: 'E_VALIDATION',
        message: `Missing required positional argument: ${argument.toUpperCase()}`,
        fix: `Usage: cleo ${name} <${argument}> [options]`,
      },
    });

    const help = runCli([name, '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain(`cleo ${name}`);
  });

  it('a bare group still shows its help and exits 0', () => {
    expect(runCli(['docs']).status).toBe(0);
  });
});
