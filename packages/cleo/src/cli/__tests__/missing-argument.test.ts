/**
 * T16410: a command called without an argument it needs must fail. `add`,
 * `update`, `verify`, `import` and `schema` printed their help and exited 0,
 * which a script or an agent takes for success.
 *
 * The line: a command GROUP called bare (`cleo docs`) may print its help and
 * exit 0, because it names nothing to do. A command that does something may not.
 *
 * @task T16410
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { ArgsDef, CommandDef } from 'citty';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COMMAND_MANIFEST } from '../generated/command-manifest.js';
import { lazyCommand } from '../lazy-command.js';
import { defineCommand, parseArgs, runCommand, showUsage } from '../lib/define-cli-command.js';
import { usageLine } from '../resolve-subcommand.js';
import { assertSpawnReachedCommand, parseSoleEnvelope } from './helpers/envelope.js';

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

interface Leaf {
  readonly path: string;
  readonly command: CommandDef;
  readonly args: ArgsDef;
}

async function resolved<T>(value: unknown): Promise<T> {
  return (await (typeof value === 'function' ? value() : value)) as T;
}

/** Every command below `command` that has no subcommands. */
async function leavesOf(path: string, command: CommandDef): Promise<Leaf[]> {
  const children = Object.entries(
    (await resolved<Record<string, unknown> | undefined>(command.subCommands)) ?? {},
  );
  if (children.length === 0) {
    return [{ path, command, args: (await resolved<ArgsDef | undefined>(command.args)) ?? {} }];
  }
  const nested = await Promise.all(
    children.map(async ([name, child]) =>
      leavesOf(`${path} ${name}`, await resolved<CommandDef>(child)),
    ),
  );
  return nested.flat();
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

/** What citty throws for a call with no arguments, or `undefined` when it accepts it. */
function refusal(args: ArgsDef): unknown {
  try {
    parseArgs([], args);
    return undefined;
  } catch (error) {
    return error;
  }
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
  const leaves: Leaf[] = [];

  beforeAll(async () => {
    for (const entry of COMMAND_MANIFEST) {
      leaves.push(...(await leavesOf(entry.name, await entry.load())));
    }
  }, 180_000);

  it('no command that does something answers a call with its help and exit 0', () => {
    const found = leaves.filter((leaf) => printsHelp(leaf.command)).map((leaf) => leaf.path);
    expect(
      found.sort(),
      'declare the argument `required: true`, or use assertArgument (lib/strict-args.ts)',
    ).toEqual(Object.keys(HELP_ON_BARE_CALL).sort());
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

  it('a call without a required argument is refused, and the usage names it', async () => {
    const withRequired = leaves.filter((leaf) => requiredArguments(leaf.args).length > 0);
    expect(withRequired.length).toBeGreaterThan(0);
    for (const leaf of withRequired) {
      expect(refusal(leaf.args), leaf.path).toMatchObject({ name: 'CLIError', code: 'EARG' });
      const usage = await usageLine(root, leaf.path.split(' '), '');
      expect(usage).toContain(`cleo ${leaf.path} `);
      for (const name of requiredArguments(leaf.args)) {
        expect(usage, leaf.path).toMatch(new RegExp(`(?:<${name}>|--${name} )`));
      }
    }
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
