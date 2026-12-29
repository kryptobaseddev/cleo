/**
 * Every command and flag that the "store is busy" refusal of `cleo restore
 * backup` advises exists in the CLI (T16479: it once advised `--force`, which
 * the command does not have). The texts are read from the source of the
 * refusal, so a new one is covered without touching this test.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArgsDef, CommandDef } from 'citty';
import { describe, expect, it } from 'vitest';
import { backupCommand } from '../backup.js';
import { daemonCommand } from '../daemon.js';
import { restoreCommand } from '../restore.js';

const ROOTS: Record<string, CommandDef> = {
  backup: backupCommand,
  daemon: daemonCommand,
  restore: restoreCommand,
};

async function resolved<T>(value: T | Promise<T> | (() => T | Promise<T>)): Promise<T> {
  return typeof value === 'function' ? await (value as () => T | Promise<T>)() : await value;
}

/** Walk `words` down from the root command; the last command reached and its flags. */
async function findCommand(words: readonly string[]): Promise<ArgsDef> {
  let command = ROOTS[words[0] ?? ''];
  if (!command) throw new Error(`no command: cleo ${words.join(' ')}`);
  for (const word of words.slice(1)) {
    const children = await resolved(command.subCommands ?? {});
    const child = children[word];
    if (!child) throw new Error(`no command: cleo ${words.join(' ')}`);
    command = (await resolved(child)) as CommandDef;
  }
  return await resolved(command.args ?? {});
}

const source = readFileSync(
  join(import.meta.dirname, '../../../../../core/src/store/restore-store.ts'),
  'utf8',
);
/** The arguments of every E_RESTORE_STORE_BUSY refusal. */
const refusals = source
  .split("'E_RESTORE_STORE_BUSY',")
  .slice(1)
  // `${global ? ' --scope global' : ''}` reads as its longer form.
  .map((rest) =>
    rest.slice(0, rest.search(/\n\s+\);/)).replace(/\$\{[^{}?]*\? '( --[^']*)' : ''\}/g, '$1'),
  );
const advised = refusals.flatMap((text) =>
  [...text.matchAll(/\\?`cleo ([^`\\]+)\\?`/g)].map((match) => match[1] ?? ''),
);

describe('the fix texts of E_RESTORE_STORE_BUSY', () => {
  it('advise at least the daemon stop and the vouched restore', () => {
    expect(advised.some((c) => c.startsWith('daemon stop'))).toBe(true);
    expect(advised).toContain('restore backup --scope global --id <backupId> --force');
    expect(advised.some((c) => c.startsWith('backup recover tasks'))).toBe(true);
  });

  it.each(advised)('cleo %s exists with its flags', async (command) => {
    const words = command.replace(/<[^>]*>/g, '').split(/\s+/);
    const firstFlag = words.findIndex((word) => word.startsWith('--'));
    const args = await findCommand(firstFlag === -1 ? words : words.slice(0, firstFlag));
    for (const flag of words.filter((word) => word.startsWith('--'))) {
      expect(Object.keys(args)).toContain(flag.slice(2));
    }
  });

  it('name no flag outside a full command that restore backup does not have', async () => {
    const args = Object.keys(await findCommand(['restore', 'backup']));
    for (const text of refusals) {
      const prose = text.replace(/\\?`cleo [^`\\]+\\?`/g, '');
      for (const flag of prose.matchAll(/\s--([a-z-]+)/g)) expect(args).toContain(flag[1]);
    }
  });
});
