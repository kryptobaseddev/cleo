/**
 * An unknown flag's `fix` is the caller's own command rewritten with the
 * closest valid flag, so an agent that runs the fix runs a working command
 * (T14867). `Did you mean` stays in the message.
 *
 * @task T14867
 */

import type { ArgsDef, CommandDef } from 'citty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyCommand } from '../../lazy-command.js';
import { assertKnownFlags, UnknownFlagError } from '../strict-args.js';

const findArgs: ArgsDef = {
  query: { type: 'positional', required: false },
  type: { type: 'string' },
  status: { type: 'string' },
  limit: { type: 'string' },
};

/** Run `assertKnownFlags` and return the refusal it throws. */
function refusal(rawArgs: string[], schema: ArgsDef, command: string): UnknownFlagError {
  try {
    assertKnownFlags(rawArgs, schema, command);
  } catch (err) {
    if (err instanceof UnknownFlagError) return err;
    throw err;
  }
  throw new Error('expected an UnknownFlagError');
}

describe('unknown-flag fix is the rewritten command (T14867)', () => {
  it('replaces the mistyped flag with the closest valid one', () => {
    const err = refusal(['--typ', 'task'], findArgs, 'find');
    expect(err.fix).toBe('cleo find --type task');
    expect(err.message).toContain('Did you mean: --type?');
  });

  it('keeps an attached value and the other arguments, quoting where needed', () => {
    expect(refusal(['--typ=task'], findArgs, 'find').fix).toBe('cleo find --type=task');
    expect(refusal(['error envelope', '--limt', '5'], findArgs, 'find').fix).toBe(
      "cleo find 'error envelope' --limit 5",
    );
    expect(refusal(["it's", '--limt', '5'], findArgs, 'find').fix).toBe(
      "cleo find 'it'\\''s' --limit 5",
    );
  });

  it('rewrites a multi-word command label', () => {
    expect(
      refusal(['T1', 'a.md', '--titel', 'X'], { title: { type: 'string' } }, 'docs add').fix,
    ).toBe('cleo docs add T1 a.md --title X');
  });

  it('falls back to the command help when no flag is close', () => {
    expect(refusal(['--zzzzzzzzzz'], findArgs, 'find').fix).toBe('cleo find --help');
  });

  describe('through the lazy-command chokepoint', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('emits the whole rewritten command, parent words and flags included', async () => {
      const child: CommandDef = {
        meta: { name: 'add' },
        args: { title: { type: 'string' } },
        run: () => undefined,
      };
      const parent: CommandDef = {
        meta: { name: 'docs' },
        args: { verbose: { type: 'boolean' } },
        subCommands: { add: child },
      };
      const command = lazyCommand({ name: 'docs', description: 'docs' }, async () => parent);
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('exit');
      }) as typeof process.exit);

      const rawArgs = ['--verbose', 'add', '--titel', 'Hello world'];
      await expect(command.setup?.({ rawArgs, args: { _: [] }, cmd: command })).rejects.toThrow(
        'exit',
      );
      const envelope = JSON.parse(String(stdout.mock.calls[0]?.[0])) as {
        error: { codeName: string; fix: string; retryable: boolean };
      };
      expect(envelope.error.codeName).toBe('E_UNKNOWN_FLAG');
      expect(envelope.error.retryable).toBe(false);
      expect(envelope.error.fix).toBe("cleo docs --verbose add --title 'Hello world'");
    });
  });
});
