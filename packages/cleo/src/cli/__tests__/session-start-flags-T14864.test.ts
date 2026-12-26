/**
 * cleo session start: --scope and --name are optional, --note exists (T14864).
 *
 * The defaults themselves (global scope, agent-handle name) and the note are pinned in
 * core's session-start-note-defaults-T14864.test.ts; this pins the CLI surface that used to
 * reject a bare "cleo session start" with "Missing required argument".
 */
import { describe, expect, it } from 'vitest';
import { sessionCommand } from '../commands/session.js';

type ArgDef = { required?: boolean; type?: string };

async function startArgs(): Promise<Record<string, ArgDef>> {
  const subs = await Promise.resolve(
    typeof sessionCommand.subCommands === 'function'
      ? sessionCommand.subCommands()
      : sessionCommand.subCommands,
  );
  const start = await Promise.resolve((subs as Record<string, unknown>)['start']);
  const def = (typeof start === 'function' ? await (start as () => unknown)() : start) as {
    args?: Record<string, ArgDef>;
  };
  return def.args ?? {};
}

describe('cleo session start flags (T14864)', () => {
  it('scope and name are optional so a bare start works', async () => {
    const args = await startArgs();
    expect(args['scope']).toBeDefined();
    expect(args['name']).toBeDefined();
    expect(args['scope']?.required).not.toBe(true);
    expect(args['name']?.required).not.toBe(true);
  });

  it('--note is a string flag', async () => {
    expect((await startArgs())['note']?.type).toBe('string');
  });
});
