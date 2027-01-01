/**
 * Lead command allow-list vs the live CLI (T14374).
 *
 * The runner parses argv against `LEAD_COMMAND_ALLOWLIST`; citty then parses
 * it again. They must agree, or a word the runner reads as a flag value can
 * reach citty as a subcommand (`cleo briefing --scope inject` runs
 * `briefing inject`). So every `cleo` rule must resolve to a leaf command with no
 * subcommands (including the restricted positional verbs of `cleo ask`). Every
 * flag it lists (and every global flag the command also declares) must have
 * the arity of the command's own arg definition.
 *
 * @task T14374
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  LEAD_CLEO_GLOBAL_FLAGS,
  LEAD_COMMAND_ALLOWLIST,
  type LeadFlagArity,
} from '@cleocode/contracts/operations/orchestrate.js';
import { checkLeadCommand } from '@cleocode/core/orchestration/lead-command-runner.js';
import { getProjectRoot } from '@cleocode/core/paths.js';
import {
  answerOwner,
  askDetachedOwner,
  askOwner,
  prepareOwnerQuestionRelay,
  showOwnerQuestion,
} from '@cleocode/core/tasks/owner-ask.js';
import { runCommand } from 'citty';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { askCommand } from '../commands/ask.js';
import { orchestrateCommand } from '../commands/orchestrate.js';
import { COMMAND_MANIFEST } from '../generated/command-manifest.js';

vi.mock('../../dispatch/adapters/cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../dispatch/adapters/cli.js')>()),
  dispatchFromCli: vi.fn<typeof dispatchFromCli>(),
}));

// Stop at the owner-handler boundary, before any task/receipt/MBX action.
vi.mock('@cleocode/core/tasks/owner-ask.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/owner-ask.js')>()),
  answerOwner: vi.fn<typeof answerOwner>(),
  askDetachedOwner: vi.fn<typeof askDetachedOwner>(),
  askOwner: vi.fn<typeof askOwner>(),
  prepareOwnerQuestionRelay: vi.fn<typeof prepareOwnerQuestionRelay>(),
  showOwnerQuestion: vi.fn<typeof showOwnerQuestion>(),
}));

/** The slice of a citty arg definition this test reads. */
interface ArgDef {
  readonly type?: string;
  readonly alias?: string | readonly string[];
  readonly required?: boolean;
}

/** The slice of a citty command definition this test reads. */
interface CommandShape {
  readonly args?: Readonly<Record<string, ArgDef>>;
  readonly subCommands?: Readonly<Record<string, Resolvable>>;
}

/** A citty value: the thing itself, a promise of it, or a function returning either. */
type Resolvable =
  | CommandShape
  | Promise<CommandShape>
  | (() => CommandShape | Promise<CommandShape>);

async function resolve(value: Resolvable | undefined): Promise<CommandShape | undefined> {
  return typeof value === 'function' ? await value() : await value;
}

async function loadLeaf(verb: readonly string[]): Promise<CommandShape | undefined> {
  const entry = COMMAND_MANIFEST.find((m) => m.name === verb[0]);
  if (!entry) return undefined;
  let cmd: CommandShape | undefined = (await entry.load()) as CommandShape;
  // ask is a root leaf: its first positional selects the operation and the
  // second carries the task/decision ID. Assert the exact shape below; do not
  // generalize this exception to other commands or permit citty subcommands.
  if (verb[0] === 'ask') return cmd;
  for (const word of verb.slice(1)) cmd = await resolve(cmd?.subCommands?.[word]);
  return cmd;
}

/** The arg a `--flag` token selects (by key or alias), if the command declares one. */
function argFor(cmd: CommandShape, flag: string): ArgDef | undefined {
  const name = flag.replace(/^--/, '');
  for (const [key, def] of Object.entries(cmd.args ?? {})) {
    const aliases = def.alias === undefined ? [] : [def.alias].flat();
    if (key === name || aliases.includes(name)) return def;
  }
  return undefined;
}

function arityOf(def: ArgDef): LeadFlagArity | 'positional' {
  if (def.type === 'positional') return 'positional';
  return def.type === 'boolean' ? 'boolean' : 'value';
}

describe('LEAD_COMMAND_ALLOWLIST matches the CLI (T14374)', () => {
  it.each(
    LEAD_COMMAND_ALLOWLIST.cleo.map((rule) => [rule.verb.join(' '), rule] as const),
  )('cleo %s is a leaf whose flags match its arg definitions', async (_name, rule) => {
    const cmd = await loadLeaf(rule.verb);
    expect(cmd, `cleo ${rule.verb.join(' ')} exists`).toBeDefined();
    if (!cmd) return;
    expect(Object.keys(cmd.subCommands ?? {}), 'a leaf has no subcommands').toEqual([]);

    for (const [flag, arity] of Object.entries(rule.flags ?? {})) {
      const def = argFor(cmd, flag);
      expect(def, `${flag} is declared`).toBeDefined();
      if (def) expect(arityOf(def), `${flag} arity`).toBe(arity);
    }
    for (const [flag, arity] of Object.entries(LEAD_CLEO_GLOBAL_FLAGS)) {
      const def = argFor(cmd, flag);
      if (def) expect(arityOf(def), `global ${flag} arity`).toBe(arity);
    }
    const positionals = Object.values(cmd.args ?? {}).filter((d) => d.type === 'positional');
    if (rule.verb[0] === 'ask') {
      expect(cmd).toBe(askCommand);
      expect(rule.verb).toHaveLength(2);
      expect(['request', 'relay', 'answer']).toContain(rule.verb[1]);
      expect(Object.entries(cmd.args ?? {}).filter(([, def]) => def.type === 'positional')).toEqual(
        [
          ['target', expect.objectContaining({ required: true })],
          ['decision', expect.objectContaining({ required: false })],
        ],
      );
      expect(rule.positionals).toBe(1);
      if (rule.verb[1] === 'request') {
        expect(rule.flags).toEqual({ '--request': 'value' });
        expect(rule.requireFlags).toEqual(['--request']);
      } else if (rule.verb[1] === 'relay') {
        expect(rule.flags ?? {}).toEqual({});
        expect(rule.requireFlags ?? []).toEqual([]);
      } else {
        expect(rule.flags).toEqual({
          '--via': 'value',
          '--source': 'value',
          '--option': 'value',
        });
        expect(rule.flagValues).toEqual({ '--via': ['mbx-owner'] });
        expect(rule.requireFlags).toEqual(['--via', '--source', '--option']);
      }
    } else if ((rule.positionals ?? 0) > 0) {
      expect(positionals.length).toBeGreaterThan(0);
    }
  });
});

describe('detached lead ask grammar reaches only its intended citty handler', () => {
  const request = {
    question: 'Which synthetic option?',
    options: [
      { label: 'A', description: 'First' },
      { label: 'B', description: 'Second' },
    ],
    recommended: 'A',
  };
  const json = JSON.stringify(request);
  const stop = new Error('synthetic owner handler reached');
  const handlers = [
    answerOwner,
    askDetachedOwner,
    askOwner,
    prepareOwnerQuestionRelay,
    showOwnerQuestion,
  ] as const;

  beforeEach(() => {
    for (const handler of handlers) vi.mocked(handler).mockReset().mockRejectedValue(stop);
  });

  it.each([
    {
      argv: ['request', 'T1', '--request', json],
      handler: askDetachedOwner,
      args: ['T1', request],
    },
    {
      argv: ['request', 'T1', `--request=${json}`],
      handler: askDetachedOwner,
      args: ['T1', request],
    },
    { argv: ['relay', 'D1'], handler: prepareOwnerQuestionRelay, args: ['D1'] },
    {
      argv: ['answer', 'D1', '--via', 'mbx-owner', '--source', 'msg-1', '--option', 'A'],
      handler: answerOwner,
      args: [{ decisionId: 'D1', via: 'mbx-owner', source: 'msg-1', option: 'A' }],
    },
    {
      argv: ['answer', 'D1', '--via=mbx-owner', '--source=msg-1', '--option=relay'],
      handler: answerOwner,
      args: [{ decisionId: 'D1', via: 'mbx-owner', source: 'msg-1', option: 'relay' }],
    },
  ])('dispatches the approved argv $argv to exactly one handler', async ({
    argv,
    handler,
    args,
  }) => {
    expect(checkLeadCommand(['cleo', 'ask', ...argv])).toEqual({ allowed: true });
    await expect(runCommand(askCommand, { rawArgs: argv })).rejects.toBe(stop);
    expect(handler).toHaveBeenCalledExactlyOnceWith(getProjectRoot(), ...args);
    for (const other of handlers) {
      if (other !== handler) expect(other).not.toHaveBeenCalled();
    }
  });

  it.each([
    [['T1', '--request', json]],
    [['show', 'D1']],
    [['--request', 'request', 'T1']],
    [['--option', 'answer', 'D1']],
    [['request', '--request', json, 'T1']],
    [['request', 'D1', '--request', json]],
    [['request', 'T1']],
    [['relay']],
    [['relay', 'D1', 'D2']],
    [['relay', 'D1', '--project', 'foreign']],
    [['answer', 'D1', '--option', 'A']],
    [['answer', 'D1', '--via', 'ask-tool', '--source', 'msg-1', '--option', 'A']],
    [['answer', 'D1', '--via', 'mbx-owner', '--option', 'A']],
    [
      [
        'answer',
        'D1',
        '--via',
        'mbx-owner',
        '--source',
        'msg-1',
        '--option',
        'A',
        '--via=ask-tool',
      ],
    ],
    [['answer', 'D1', '--via', '--source', 'msg-1', '--option', 'A']],
    [['answer', 'D1', '--via=mbx-owner', '--source=msg-1', '--option=A', '--note=manual']],
  ])('refuses malformed, legacy, or flag-as-command argv before dispatch: %j', (argv) => {
    // Legacy/manual commands may remain available to interactive users; the
    // detached runner must refuse them without starting the CLI at all.
    expect(checkLeadCommand(['cleo', 'ask', ...argv])).toMatchObject({ allowed: false });
    for (const handler of handlers) expect(handler).not.toHaveBeenCalled();
  });
});

describe('orchestrate status epic scope (T14478)', () => {
  beforeEach(() => {
    vi.mocked(dispatchFromCli).mockClear();
  });

  it.each([
    { argv: [], epicId: undefined },
    { argv: ['T1'], epicId: 'T1' },
    { argv: ['--epic', 'T1'], epicId: 'T1' },
    { argv: ['--epic=T1'], epicId: 'T1' },
    { argv: ['T1', '--epic', 'T1'], epicId: 'T1' },
  ])('dispatches the parsed scope for $argv', async ({ argv, epicId }) => {
    await runCommand(orchestrateCommand, { rawArgs: ['status', ...argv] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'query',
      'orchestrate',
      'status',
      { epicId },
      { command: 'orchestrate' },
    );
  });

  it.each([
    [['T1', '--epic', 'T2']],
    [['T1', '--epic', 'T2', '--merge-queue']],
  ])('refuses a positional epic beside a different --epic: %j (T14533)', async (argv) => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const before = process.exitCode;
    try {
      await runCommand(orchestrateCommand, { rawArgs: ['status', ...argv] });
      expect(dispatchFromCli).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(ExitCode.INVALID_INPUT);
    } finally {
      process.exitCode = before;
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});
