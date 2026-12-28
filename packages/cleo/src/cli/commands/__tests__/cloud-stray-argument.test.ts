/**
 * A stray word on a cloud write command is refused before it runs (T15764):
 * `cleo cloud sync status` ran a full `cloud.sync` on Axiom 2026.12.19, because
 * `cloud sync` declares no positional and citty ignored the word. Every runner
 * is a stub and `fetch` throws, so no case can reach Cleo Nexus or a store.
 *
 * @task T15764
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyCommand, preflightCommand } from '../../lazy-command.js';
import { runCommand } from '../../lib/define-cli-command.js';
import * as cloudCli from '../../lib/nexus-cloud-cli.js';
import * as vaultCli from '../../lib/nexus-vault-cli.js';
import { acceptExtraWords, assertNoStrayWords } from '../../lib/strict-args.js';
import * as renderers from '../../renderers/index.js';

vi.mock('../../lib/nexus-vault-cli.js', () => ({
  runCloudActivity: vi.fn(),
  runCloudConflicts: vi.fn(),
  runCloudLease: vi.fn(),
  runCloudPull: vi.fn(),
  runCloudPush: vi.fn(),
  runCloudRestore: vi.fn(),
  runCloudSync: vi.fn(),
  runCloudVault: vi.fn(),
  runCloudVerify: vi.fn(),
}));

vi.mock('../../lib/nexus-cloud-cli.js', () => ({
  runCloudDevices: vi.fn(),
  runCloudFleet: vi.fn(),
  runCloudProjects: vi.fn(),
  runCloudStatus: vi.fn(),
  runCloudWhoami: vi.fn(),
}));

vi.mock('../../renderers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../renderers/index.js')>()),
  cliError: vi.fn(),
}));

/** Thrown by the stubbed `process.exit`, so a refusal ends the dispatch. */
class ExitCalled extends Error {}

/** The lazy wrapper the CLI registers for `cleo cloud`, over the stubbed runners. */
function cloudWrapper(): CommandDef {
  return lazyCommand({ name: 'cloud', description: 'cloud' }, async () => {
    const { cloudCommand } = await import('../cloud.js');
    return cloudCommand;
  });
}

const fetchSpy = vi.fn(async (): Promise<Response> => {
  throw new Error('network is forbidden in this test');
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchSpy);
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new ExitCalled();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The `cliError` envelope fields of the one refusal rendered. */
function refusal(): { message: string; name: unknown; fix: unknown; commands: string[] } {
  const calls = vi.mocked(renderers.cliError).mock.calls;
  expect(calls).toHaveLength(1);
  const [message, , details] = calls[0] ?? [];
  const alternatives = (details?.alternatives ?? []) as ReadonlyArray<{ command: string }>;
  return {
    message: String(message),
    name: details?.name,
    fix: details?.fix,
    commands: alternatives.map((a) => a.command),
  };
}

describe('cleo cloud sync <stray word> (T15764)', () => {
  it('refuses `cloud sync status` and never calls the sync runner', async () => {
    await expect(runCommand(cloudWrapper(), { rawArgs: ['sync', 'status'] })).rejects.toThrow(
      ExitCalled,
    );
    expect(vaultCli.runCloudSync).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const r = refusal();
    expect(r.name).toBe('E_UNEXPECTED_ARGUMENT');
    expect(r.message).toContain("'status'");
    expect(r.message).toContain('cloud sync');
    expect(r.fix).toBe('cleo cloud status');
    expect(r.commands).toEqual([
      'cleo cloud status',
      'cleo cloud sync --scope project',
      'cleo cloud sync --scope global',
      'cleo cloud sync --help',
    ]);
    expect(process.exit).toHaveBeenCalledWith(6);
  });

  it('refuses a stray word after flags and after a `--` terminator', async () => {
    for (const rawArgs of [
      ['sync', '--scope', 'project', 'status'],
      ['sync', '--json', 'status'],
      ['sync', '--', 'status'],
    ]) {
      vi.mocked(renderers.cliError).mockClear();
      await expect(runCommand(cloudWrapper(), { rawArgs })).rejects.toThrow(ExitCalled);
      expect(refusal().message).toContain("'status'");
    }
    expect(vaultCli.runCloudSync).not.toHaveBeenCalled();
  });

  it('still runs an intentional sync with --scope project or --scope global', async () => {
    for (const scope of ['project', 'global']) {
      await runCommand(cloudWrapper(), { rawArgs: ['sync', '--scope', scope] });
      await runCommand(cloudWrapper(), { rawArgs: ['sync', `--scope=${scope}`, '--json'] });
    }
    await runCommand(cloudWrapper(), { rawArgs: ['sync'] });
    const scopes = vi.mocked(vaultCli.runCloudSync).mock.calls.map(([args]) => args['scope']);
    expect(scopes).toEqual(['project', 'project', 'global', 'global', undefined]);
    expect(renderers.cliError).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('closes the same hole on push, pull, rotate and listen', async () => {
    for (const verb of ['push', 'pull', 'rotate', 'listen']) {
      vi.mocked(renderers.cliError).mockClear();
      await expect(runCommand(cloudWrapper(), { rawArgs: [verb, 'status'] })).rejects.toThrow(
        ExitCalled,
      );
      expect(refusal().name).toBe('E_UNEXPECTED_ARGUMENT');
    }
    expect(vaultCli.runCloudPush).not.toHaveBeenCalled();
    expect(vaultCli.runCloudPull).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('leaves commands that take positionals alone', async () => {
    await runCommand(cloudWrapper(), { rawArgs: ['projects', 'show', 'p1'] });
    await runCommand(cloudWrapper(), { rawArgs: ['restore', 'my-project'] });
    await runCommand(cloudWrapper(), { rawArgs: ['lease', 'release'] });
    await runCommand(cloudWrapper(), { rawArgs: ['conflicts', 'resolve', 'c1'] });
    expect(cloudCli.runCloudProjects).toHaveBeenCalledOnce();
    expect(vaultCli.runCloudRestore).toHaveBeenCalledOnce();
    expect(vaultCli.runCloudLease).toHaveBeenCalledOnce();
    expect(vaultCli.runCloudConflicts).toHaveBeenCalledOnce();
    expect(renderers.cliError).not.toHaveBeenCalled();
  });
});

describe('preflightCommand (T15764)', () => {
  it('refuses the stray word without running any command', async () => {
    const subCommands = { cloud: cloudWrapper() };
    await expect(preflightCommand(subCommands, ['cloud', 'sync', 'status'])).rejects.toThrow(
      ExitCalled,
    );
    await preflightCommand(subCommands, ['cloud', 'sync', '--scope', 'global']);
    await preflightCommand(subCommands, ['--json', 'cloud', 'sync']);
    expect(vaultCli.runCloudSync).not.toHaveBeenCalled();
    expect(renderers.cliError).toHaveBeenCalledOnce();
  });

  it('runs before the startup bookkeeping in the CLI entry point', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, '..', '..', 'index.ts'), 'utf-8');
    const preflight = source.indexOf('await preflightCommand(subCommands, normalizedArgv)');
    expect(preflight).toBeGreaterThan(-1);
    for (const later of [
      'await runStartupMaintenance()',
      'await maybeSpawnMergeSweep(',
      'await maybeSpawnCensus(',
      'recordProjectEncounter(undefined',
      'heartbeatThisDevice()',
      'startProjectPresenceRefresh(',
      'startCommandAutoSync(',
      'await runCommand(cmd, { rawArgs })',
    ]) {
      expect(source.indexOf(later), later).toBeGreaterThan(preflight);
    }
  });
});

describe('assertNoStrayWords (T15764, T16069)', () => {
  const schema = { scope: { type: 'string' as const }, json: { type: 'boolean' as const } };
  const withId = { ...schema, id: { type: 'positional' as const } };
  const check = (rawArgs: string[], args: Parameters<typeof assertNoStrayWords>[2] = schema) =>
    assertNoStrayWords({}, rawArgs, args, 'x');

  it('never counts a flag value or the --describe sentinel', () => {
    expect(() => check(['--describe', '__cleo_describe__'])).not.toThrow();
    expect(() => check(['--field', '/data'])).not.toThrow();
    expect(() => check(['--scope', 'global'])).not.toThrow();
    expect(() => check(['status'])).toThrow(
      /'x' takes no positional argument, got 'status'.*cleo x --help/,
    );
  });

  it('allows the declared positionals and refuses the word after them', () => {
    expect(() => check(['T1', '--json'], withId)).not.toThrow();
    expect(() => check(['T1', 'T2'], withId)).toThrow(/takes only <id>.*got extra 'T2'/);
    // `--id T1` fills the positional, so a further word is stray.
    expect(() => check(['--id', 'T1'], withId)).not.toThrow();
    expect(() => check(['--id', 'T1', 'T2'], withId)).toThrow(/got extra 'T2'/);
  });

  it('names the switch a value was given to, and only then', () => {
    expect(() => check(['--json', 'false'])).toThrow(
      /'--json' takes no value; leave it out to turn it off/,
    );
    expect(() => check(['--json', 'status'])).not.toThrow(/takes no value/);
    expect(() => check(['--scope', 'x', 'false'])).not.toThrow(/takes no value/);
  });

  it('leaves a command that declares extra words alone', () => {
    const command = {};
    acceptExtraWords(command);
    expect(() => assertNoStrayWords(command, ['a', 'b'], schema, 'x')).not.toThrow();
  });
});
