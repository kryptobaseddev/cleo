/**
 * Every command refuses a word it does not read, before anything runs (T16069):
 * `cleo maintain status` ran the memory consolidation on a live store. Each
 * command of the manifest gets a stray word through the preflight the CLI runs
 * before its startup work, with every `setup` and `run` replaced by a spy.
 *
 * @task T16069
 */

import type { ArgsDef, CommandDef, Resolvable } from 'citty';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COMMAND_MANIFEST } from '../generated/command-manifest.js';
import { lazyCommand, preflightCommand } from '../lazy-command.js';
import { acceptsExtraWords } from '../lib/strict-args.js';
import * as renderers from '../renderers/index.js';

vi.mock('../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../renderers/index.js')>()),
  cliError: vi.fn(),
}));

/** Thrown by the stubbed `process.exit`, so a refusal ends the preflight. */
class ExitCalled extends Error {}

const STRAY = 'zz-stray-word';
const ran = vi.fn();
const subCommands: Record<string, CommandDef> = {};
/** Every command path with the words that fill its positionals. */
const paths: { path: string[]; words: string[]; group: boolean; extraWords: boolean }[] = [];

async function resolve<T>(value: Resolvable<T> | undefined): Promise<T | undefined> {
  return typeof value === 'function' ? (value as () => T | Promise<T>)() : value;
}

async function collect(command: CommandDef, path: string[]): Promise<void> {
  const args = (await resolve<ArgsDef>(command.args)) ?? {};
  const children = Object.entries((await resolve(command.subCommands)) ?? {});
  paths.push({
    path,
    words: Object.values(args).flatMap((def) => (def.type === 'positional' ? ['w'] : [])),
    group: children.length > 0,
    extraWords: acceptsExtraWords(command),
  });
  command.setup = ran;
  command.run = ran;
  for (const [name, child] of children) {
    const resolved = await resolve(child);
    if (resolved) await collect(resolved, [...path, name]);
  }
}

beforeAll(async () => {
  for (const entry of COMMAND_MANIFEST) {
    const command = await entry.load();
    subCommands[entry.name] = lazyCommand(entry, async () => command);
    await collect(command, [entry.name]);
  }
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a stray word on every command (T16069)', () => {
  it('is accepted only by the commands that read extra words', () => {
    const accepting = paths.filter((p) => p.extraWords).map((p) => p.path.join(' '));
    expect(accepting.sort()).toEqual([
      'done',
      'export-tasks',
      'hook run',
      'memory fetch',
      'run',
      'show',
    ]);
  });

  it('is refused by every other command, and nothing runs', async () => {
    expect(paths.length).toBeGreaterThan(900);
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new ExitCalled();
    });
    const wrong: string[] = [];
    for (const { path, words, group, extraWords } of paths) {
      if (extraWords) continue;
      vi.mocked(renderers.cliError).mockClear();
      const rawArgs = [...path, ...(group ? [] : words), STRAY];
      const refused = await preflightCommand(subCommands, rawArgs).then(
        () => false,
        (err: unknown) => err instanceof ExitCalled,
      );
      const [message, , details] = vi.mocked(renderers.cliError).mock.calls[0] ?? [];
      const code = group ? 'E_UNKNOWN_COMMAND' : 'E_UNEXPECTED_ARGUMENT';
      if (!refused || details?.name !== code || !String(message).includes(STRAY)) {
        wrong.push(`${path.join(' ')}: ${details?.name ?? 'not refused'}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(ran).not.toHaveBeenCalled();
  }, 120_000);
});
